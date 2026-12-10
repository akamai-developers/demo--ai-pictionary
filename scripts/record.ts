/**
 * npm run record
 *
 * Runs real matches end to end against the live API and saves each one as
 * a replay file: both sides' timed model output, token counts, and the
 * judge's guesses. Model pairs are planned so every drawing model appears.
 *
 *   npm run record                          16 matches into data/recordings/
 *   npm run record -- --matches 4 --pause 10
 *   npm run record -- --out /tmp/rec
 *
 * Writes <out>/<id>.json, <out>/png/<id>-a.png and -b.png, and
 * <out>/contact.png with every match in a row. Look at the contact sheet,
 * then copy the best files into replays/. Matches run one at a time with a
 * pause between them, because the endpoint rate-limits requests per key.
 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { drawModels, type AkamaiModel } from "@config/models";
import { PROMPT_CARDS, SUBJECTS, TWISTS, getCard } from "@config/prompts";
import { runLiveMatch, toReplayFile } from "@/server/inference/match";
import { rasterize } from "@/server/svg/raster";
import type { PromptKind, Side } from "@/shared/protocol";
import { requireLiveClient, seconds, slug, timestamp, writeContactSheet, type Tile } from "./lib/cli";

const { values } = parseArgs({
  options: {
    matches: { type: "string", default: "16" },
    out: { type: "string", default: "data/recordings" },
    pause: { type: "string", default: "6" },
    seed: { type: "string" },
    cards: { type: "string" },
  },
});

/** Small seeded generator, so a plan can be repeated with --seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Pairs of distinct models. Every model appears before any appears twice more than another. */
export function planPairs(models: readonly AkamaiModel[], count: number, random: () => number): [AkamaiModel, AkamaiModel][] {
  const slots: AkamaiModel[] = [];
  while (slots.length < count * 2) slots.push(...shuffled(models, random));
  const pairs: [AkamaiModel, AkamaiModel][] = [];
  for (let i = 0; i < count * 2; i += 2) {
    if (slots[i].id === slots[i + 1].id) {
      const swap = slots.findIndex((m, j) => j > i + 1 && m.id !== slots[i].id);
      if (swap !== -1) [slots[i + 1], slots[swap]] = [slots[swap], slots[i + 1]];
    }
    pairs.push([slots[i], slots[i + 1]]);
  }
  return pairs;
}

interface PlannedPrompt {
  text: string;
  kind: PromptKind;
  id: string;
}

/** Mostly cards, every fourth a remix. No prompt twice. */
function planPrompts(count: number, random: () => number): PlannedPrompt[] {
  const cards = shuffled(PROMPT_CARDS, random);
  const remixes = shuffled(
    SUBJECTS.flatMap((s) => TWISTS.map((t) => ({ text: `${s.phrase} ${t.label}`, id: `${s.id}-${t.id}` }))),
    random,
  );
  // Some remixes are also cards ("A pelican riding a bicycle"). Never plan one text twice.
  const cardTexts = new Set(PROMPT_CARDS.map((card) => card.text));
  const freshRemixes = remixes.filter((remix) => !cardTexts.has(remix.text));
  const out: PlannedPrompt[] = [];
  for (let i = 0; i < count; i++) {
    const remix = i % 4 === 3 || cards.length === 0;
    const pick = remix ? freshRemixes.shift()! : cards.shift()!;
    out.push({ text: pick.text, kind: remix ? "remix" : "card", id: pick.id });
  }
  return out;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const { client, judgeModelId } = requireLiveClient("record");
  const selected = values.cards?.split(",").map((id): PlannedPrompt => {
    const card = getCard(id.trim());
    if (!card) throw new Error(`Unknown prompt card: ${id}`);
    return { id: card.id, text: card.text, kind: "card" };
  });
  const count = selected?.length ?? Math.max(1, Number(values.matches));
  const random = seeded(values.seed ? Number(values.seed) : Date.now());
  const outDir = path.resolve(values.out!);
  const pngDir = path.join(outDir, "png");
  fs.mkdirSync(pngDir, { recursive: true });

  const pairs = planPairs(drawModels(), count, random);
  const prompts = selected ?? planPrompts(count, random);
  const rows: Tile[][] = [];
  console.log(`Recording ${count} matches into ${path.relative(process.cwd(), outDir) || "."}/ (judge: ${judgeModelId}).\n`);

  for (let i = 0; i < count; i++) {
    const [modelA, modelB] = pairs[i];
    const prompt = prompts[i];
    let id = slug(prompt.id);
    for (let n = 2; fs.existsSync(path.join(outDir, `${id}.json`)); n++) id = `${slug(prompt.id)}-${n}`;
    const matchId = `r${timestamp().slice(11, 19).replace(/-/g, "")}${i}`;

    const result = await runLiveMatch({
      client,
      matchId,
      prompt: prompt.text,
      promptKind: prompt.kind,
      models: { a: modelA, b: modelB },
      judgeModelId,
    });

    const replay = toReplayFile(result, id);
    fs.writeFileSync(path.join(outDir, `${id}.json`), `${JSON.stringify(replay)}\n`);
    const row: Tile[] = [];
    const parts: string[] = [];
    for (const side of ["a", "b"] as Side[]) {
      const s = result.sides[side];
      const r = s.drawn.result;
      const png = r.status === "done" ? await rasterize(r.svg, { width: 400 }) : null;
      if (png) fs.writeFileSync(path.join(pngDir, `${id}-${side}.png`), png);
      const judge = s.judge;
      const verdict = judge?.score ? `${judge.score.match ? "MATCH" : "MISS"} ${Math.round(judge.score.similarity * 100)}%` : "no score";
      row.push({
        png,
        empty: r.end,
        lines: [
          `${side.toUpperCase()} ${s.model.id}${side === "a" ? `  [${id}]` : ""}`,
          `${seconds(r.telemetry.elapsedMs)} ${r.telemetry.tokens} tok ${r.stats.shapes} shapes ${r.end}`,
          judge ? `${verdict} "${judge.guess}"` : "not judged",
        ],
      });
      parts.push(
        `${side.toUpperCase()} ${s.model.id} ${r.status} ${r.end} ${seconds(r.telemetry.elapsedMs)} ${r.telemetry.tokens} tok` +
          `${judge ? ` "${judge.guess}" ${judge.score ? `${judge.score.match ? "MATCH" : "MISS"} ${judge.score.raw}` : judge.error ?? ""}` : ""}`,
      );
    }
    rows.push(row);
    console.log(`${String(i + 1).padStart(2)}. ${id}: "${prompt.text}" winner ${result.judgeWinner.toUpperCase()}\n    ${parts.join("\n    ")}`);
    writeContactSheet(path.join(outDir, "contact.png"), rows, 280);
    if (i < count - 1) await sleep(Number(values.pause) * 1000);
  }
  console.log(`\nWrote ${count} recordings and contact.png to ${path.relative(process.cwd(), outDir)}/`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
