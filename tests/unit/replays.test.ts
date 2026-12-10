/**
 * The bundled recordings in replays/. The app runs from these with no API
 * key, so they have to be valid, complete, safe, and blind.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ARENA_TIMINGS } from "@config/arena";
import { AKAMAI_MODELS, drawModels, getModel } from "@config/models";
import { PROMPT_CARDS, SUBJECTS, TWISTS } from "@config/prompts";
import { ManualClock } from "@/server/clock";
import { NO_GUESS } from "@/server/inference/judge";
import { runSide, type DrawEvent, type SideResult } from "@/server/inference/side";
import { loadReplays, type ReplayFile, type ReplaySide } from "@/server/replay/format";
import { replayDeltas } from "@/server/replay/playback";
import { blindRedactor } from "@/server/svg/redact";
import { assertCleanSvg, assertResvgParses } from "../helpers/svg";

const DIR = path.resolve(__dirname, "../../replays");
const { replays, rejected } = loadReplays(DIR);

async function play(replay: ReplayFile, side: "a" | "b"): Promise<{ result: SideResult; events: DrawEvent[] }> {
  const clock = new ManualClock();
  const events: DrawEvent[] = [];
  const recorded: ReplaySide = replay.sides[side];
  const promise = runSide({
    side,
    open: (signal) => Promise.resolve(replayDeltas(recorded, clock, signal)),
    idPrefix: `${replay.id}-${side}`,
    redact: blindRedactor(),
    clock,
    firstTokenTimeoutMs: getModel(recorded.modelId)?.request?.firstTokenTimeoutMs ?? ARENA_TIMINGS.firstTokenTimeoutMs,
    deadline: clock.now() + ARENA_TIMINGS.drawCapMs,
    onEvent: (event) => events.push(event),
  });
  await clock.runAll();
  return { result: await promise, events };
}

describe("bundled replays", () => {
  it("has at least 12 valid files and nothing rejected", () => {
    expect(rejected).toEqual([]);
    expect(replays.length).toBeGreaterThanOrEqual(12);
  });

  it("names each file after its id, with no duplicates", () => {
    const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".json")).sort();
    expect(files).toEqual(replays.map((r) => `${r.id}.json`).sort());
  });

  it("covers every drawing model in the catalog", () => {
    const seen = new Set(replays.flatMap((r) => [r.sides.a.modelId, r.sides.b.modelId]));
    expect(drawModels().map((m) => m.id).filter((id) => !seen.has(id))).toEqual([]);
    for (const id of seen) expect(getModel(id)?.capabilities, id).toContain("draw");
  });

  it("uses prompts a player can pick, each pair of models different", () => {
    const remixes = new Set(SUBJECTS.flatMap((s) => TWISTS.map((t) => `${s.phrase} ${t.label}`)));
    for (const replay of replays) {
      const known = PROMPT_CARDS.some((c) => c.text === replay.prompt) || remixes.has(replay.prompt);
      expect(known, replay.id).toBe(true);
      expect(replay.sides.a.modelId, replay.id).not.toBe(replay.sides.b.modelId);
    }
  });

  it("holds no request headers, keys, or tokens", () => {
    const envFile = path.resolve(__dirname, "../../.env");
    const key = fs.existsSync(envFile) ? /^AKAMAI_API_KEY=(.+)$/m.exec(fs.readFileSync(envFile, "utf8"))?.[1]?.trim() : undefined;
    for (const file of fs.readdirSync(DIR)) {
      const text = fs.readFileSync(path.join(DIR, file), "utf8");
      expect(/authorization|bearer\s|api[_-]?key|x-api|cookie/i.test(text), `${file} looks like it holds a header`).toBe(false);
      // Checked as a boolean so a failure never prints the key.
      expect(Boolean(key && key.length > 8 && text.includes(key)), `${file} contains the API key`).toBe(false);
    }
  });

  it.each(replays.map((r) => [r.id, r] as const))("%s plays back into two clean drawings inside the draw cap", async (_, replay) => {
    for (const side of ["a", "b"] as const) {
      const { result } = await play(replay, side);
      expect(result.status, `${side} status`).toBe("done");
      expect(["complete", "finished"], `${side} end`).toContain(result.end);
      expect(result.telemetry.elapsedMs).toBeLessThan(ARENA_TIMINGS.drawCapMs);
      expect(result.telemetry.ttftMs).not.toBeNull();
      expect(result.telemetry.tokens).toBeGreaterThan(0);
      // Playback ends on the same token count the live match showed.
      expect(result.telemetry.tokens, `${side} tokens`).toBe(replay.sides[side].tokens);
      assertCleanSvg(result.svg);
      assertResvgParses(result.svg);
      const judge = replay.sides[side].judge;
      expect(judge, `${side} judge`).not.toBeNull();
      expect(judge!.guess).not.toBe(NO_GUESS);
      expect(judge!.scorer).toBe("embedding");
    }
  });

  it.each(replays.map((r) => [r.id, r] as const))("%s keeps the blind before the reveal", async (_, replay) => {
    const redact = blindRedactor();
    const shown: unknown[] = [];
    for (const side of ["a", "b"] as const) {
      const { events } = await play(replay, side);
      shown.push(...events);
      // The guess bubble is on screen before the reveal too.
      shown.push({ guess: replay.sides[side].judge?.guess.replace(redact, "???") });
    }
    const text = JSON.stringify(shown).toLowerCase();
    for (const model of AKAMAI_MODELS) {
      for (const term of [model.id, model.name, model.provider]) {
        expect(text.includes(term.toLowerCase()), `"${term}" appears before the reveal`).toBe(false);
      }
    }
  });
});
