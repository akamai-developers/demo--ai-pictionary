/**
 * Recorded matches: the files in replays/.
 *
 * A recording keeps what the models sent, not what the engine made of it:
 * each side's raw reasoning and drawing text with timestamps, its token
 * counts, and the judge's guess with its raw score. Playback feeds the text
 * back through the same side runner and SVG engine as a live match, with
 * fresh ids for each run. So the booth cannot tell replay from live, every
 * engine fix applies to old recordings, and a replay file gets the same
 * sanitizing as live model output. Treat these files as untrusted.
 *
 * Files never hold the API key, request headers, or anything else from the
 * request besides the settings listed here.
 */

import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ARENA_RULES } from "@config/arena";
import { MAX_TOKEN_COUNT } from "@/server/inference/draw";
import { SIDE_ENDS, type RecordedDelta } from "@/server/inference/side";

export const REPLAY_VERSION = 1;

/** Default folder of bundled recordings, from the repo root. */
export const REPLAY_DIR = path.join(process.cwd(), "replays");

/**
 * Limits on one file. A recording is made under the 45 s draw cap, in
 * pieces merged every 50 ms, so the bundled ones stay far inside these
 * (longest side 34.5 s, 454 pieces, 304 characters a piece, 26 KB a file).
 * Without them a file could hold a gigabyte of text, or a first piece timed
 * ten minutes in.
 */
const MAX_TIME_MS = 60_000;
const MAX_PIECE_CHARS = 4_000;
const MAX_PIECES = 5_000;
/** Largest file `loadReplays` reads. */
export const MAX_REPLAY_BYTES = 1_000_000;

const tokenCount = z.number().int().min(0).max(MAX_TOKEN_COUNT);

/** [ms since the request started, "r" reasoning or "c" content, text, token count after this piece] */
const deltaSchema = z.tuple([z.number().min(0).max(MAX_TIME_MS), z.enum(["r", "c"]), z.string().max(MAX_PIECE_CHARS), tokenCount]);

const judgeSchema = z.object({
  guess: z.string().min(1).max(120),
  confidence: z.number().min(0).max(100),
  /** Embedding cosine, or word-overlap share. */
  raw: z.number().min(-1).max(1),
  scorer: z.enum(["embedding", "overlap"]),
  /** Time the judge call took. */
  ms: z.number().min(0),
});

const sideSchema = z.object({
  modelId: z.string().min(1).max(100),
  /** Settings the request used. */
  request: z
    .object({ maxTokens: z.number().int().positive(), extraBody: z.record(z.string(), z.unknown()) })
    .optional(),
  /** When the side ended, ms since its request started. */
  endMs: z.number().min(0).max(MAX_TIME_MS),
  end: z.enum(SIDE_ENDS as [string, ...string[]]),
  finishReason: z.string().max(40).nullable(),
  /** Completion tokens at the end. */
  tokens: tokenCount,
  judge: judgeSchema.nullable(),
  deltas: z.array(deltaSchema).max(MAX_PIECES),
});

export const replaySchema = z.object({
  version: z.literal(REPLAY_VERSION),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  recordedAt: z.string().max(40),
  /** DRAW_PROMPT_VERSION the drawings were made with. */
  promptVersion: z.number().int().min(1),
  /**
   * Shown as the headline and on picker cards, as it is. So it holds what an
   * operator's custom prompt may hold after cleaning: no control, format
   * (bidi overrides, zero-width), private-use, or broken surrogate characters.
   */
  prompt: z
    .string()
    .min(1)
    .max(ARENA_RULES.customPromptMaxChars)
    .regex(/^[^\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]+$/u, "has control or invisible characters")
    .regex(/\S/u, "is blank")
    // Marks stacked on one letter draw over the lines above and below the headline.
    .regex(/^(?!.*\p{M}{4})/su, "has stacked combining marks"),
  promptKind: z.enum(["card", "remix", "custom", "attract"]),
  sides: z.object({ a: sideSchema, b: sideSchema }),
});

export type ReplayFile = z.infer<typeof replaySchema>;
export type ReplaySide = ReplayFile["sides"]["a"];
export type ReplayJudge = NonNullable<ReplaySide["judge"]>;

/**
 * Merges runs of same-kind pieces that arrive within `windowMs` of the
 * first piece in the run. Each run keeps the first piece's time and the
 * last piece's token count. At 50 ms nothing visible changes and files are
 * several times smaller.
 */
export function compactDeltas(deltas: readonly RecordedDelta[], windowMs = 50): ReplaySide["deltas"] {
  const out: ReplaySide["deltas"] = [];
  for (const delta of deltas) {
    const last = out.at(-1);
    if (last && last[1] === delta.kind && delta.t - last[0] < windowMs) {
      last[2] += delta.text;
      last[3] = delta.tokens;
    } else {
      out.push([delta.t, delta.kind, delta.text, delta.tokens]);
    }
  }
  return out;
}

export function parseReplay(value: unknown): ReplayFile {
  return replaySchema.parse(value);
}

export interface LoadedReplays {
  replays: ReplayFile[];
  /** Files that could not be read or failed validation. */
  rejected: { file: string; reason: string }[];
}

/**
 * Reads every `*.json` in `dir`, sorted by name. Bad files are skipped and listed.
 *
 * The folder is read at runtime from the working directory. The ignore
 * comments stop Turbopack from tracing the whole project because of the
 * dynamic path; a standalone build must copy replays/ itself.
 */
export function loadReplays(dir: string = REPLAY_DIR): LoadedReplays {
  const replays: ReplayFile[] = [];
  const rejected: LoadedReplays["rejected"] = [];
  if (!fs.existsSync(/* turbopackIgnore: true */ dir)) return { replays, rejected };
  const files = fs
    .readdirSync(/* turbopackIgnore: true */ dir)
    .filter((file) => file.endsWith(".json"))
    .sort();
  const seen = new Set<string>();
  for (const file of files) {
    try {
      const full = path.join(/* turbopackIgnore: true */ dir, file);
      // A plain file of a sane size. Reading a pipe would block start-up, a link can point anywhere.
      const stat = fs.lstatSync(/* turbopackIgnore: true */ full);
      if (!stat.isFile()) throw new Error("not a regular file");
      if (stat.size > MAX_REPLAY_BYTES) throw new Error(`larger than ${MAX_REPLAY_BYTES} bytes`);
      let value: unknown;
      try {
        value = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ full, "utf8"));
      } catch {
        // JSON.parse quotes the start of the text in its message. Do not pass a stray file's contents on to the log.
        throw new Error("not valid JSON");
      }
      const replay = parseReplay(value);
      // The id comes from inside the file. Two files with one id would share a stored match.
      if (seen.has(replay.id)) throw new Error(`a second recording with the id "${replay.id}"`);
      seen.add(replay.id);
      replays.push(replay);
    } catch (error) {
      rejected.push({ file, reason: error instanceof Error ? error.message.slice(0, 200) : "unreadable" });
    }
  }
  return { replays, rejected };
}
