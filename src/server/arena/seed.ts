/**
 * First launch: an event with no matches gets the bundled recordings as
 * stored matches, so the leaderboard and the gallery are full before
 * anyone plays. They are stored with source "seed". They are real matches
 * recorded from the live API, so they count for Elo like live ones.
 *
 * Seeding happens once per event: when EVENT_NAME changes, the new event
 * starts from the recordings, and older events keep their data.
 */

import { DEFAULT_PNG_SIZE } from "@/server/svg/raster";
import type { ArenaStore } from "@/server/store";
import type { ReplayFile } from "@/server/replay/format";
import { playReplaySide } from "@/server/replay/playback";
import { finalWinner, judgeWinner } from "@/server/winner";
import { SIDES, type MatchRecord, type MatchSideRecord, type Side } from "@/shared/protocol";
import { seedMatchId } from "./ids";
import { recordedJudgeResult, type Rasterizer } from "./sources";

export interface SeedOptions {
  store: ArenaStore;
  eventName: string;
  replays: readonly ReplayFile[];
  rasterize: Rasterizer;
  redact: RegExp;
  /** Clock time. Seeded matches are stored as a minute apart, just before this. */
  now: number;
  log?: (message: string) => void;
}

/** An empty event name cannot be configured for a booth. Shared recording assets live here. */
export const RECORDING_LIBRARY = "";

/**
 * A new event gets its baseline. Later recordings go in the shared library so an existing event keeps its ratings.
 *
 * A recording that cannot be played or rendered is skipped, and the rest are
 * stored together at the end: a new event gets its whole baseline or, if the
 * process stops halfway, none of it and a fresh start next time. Storing
 * them one by one left an event with a few seeded matches for good, because
 * an event that has any is no longer new.
 */
export async function seedEvent(options: SeedOptions): Promise<number> {
  const { store, eventName, replays, rasterize, redact, now } = options;
  if (replays.length === 0) return 0;
  const target = store.countMatches(eventName) === 0 ? eventName : RECORDING_LIBRARY;
  const entries: Array<{ match: MatchRecord; images: Partial<Record<Side, Buffer>> }> = [];
  for (const [index, replay] of replays.entries()) {
    const localId = seedMatchId(eventName, replay.id);
    if (target !== eventName && store.hasMatch(localId)) continue;
    const id = seedMatchId(target, replay.id);
    if (store.hasMatch(id)) continue;
    let results: Awaited<ReturnType<typeof playReplaySide>>[] | null = null;
    let pngs: (Buffer | null)[] = [];
    // Twice: a renderer that was slow to start once (a cold machine) must not cost the event this
    // recording for good. One skipped now goes to the shared library on the next start, not to the event.
    for (let attempt = 1; results === null && attempt <= 2; attempt++) {
      try {
        const played = await Promise.all(SIDES.map((side) => playReplaySide(replay.sides[side], `${id}-${side}`, redact)));
        pngs = await Promise.all(
          played.map((result) => (result.status === "done" ? rasterize(result.svg, { width: DEFAULT_PNG_SIZE }) : Promise.resolve(null))),
        );
        results = played;
      } catch (error) {
        if (attempt === 2) options.log?.(`Skipped recording ${replay.id}: it could not be drawn (${error instanceof Error ? error.message : "unknown error"}).`);
      }
    }
    if (results === null) continue;
    const drawn = results;
    const sides = {} as Record<Side, MatchSideRecord>;
    SIDES.forEach((side, i) => {
      const result = drawn[i];
      const done = result.status === "done";
      sides[side] = {
        modelId: replay.sides[side].modelId,
        svg: result.svg,
        dnf: !done,
        judge: done ? recordedJudgeResult(replay.sides[side].judge, redact) : null,
        telemetry: result.telemetry,
      };
    });
    const score = (side: Side) => ({
      dnf: sides[side].dnf,
      similarity: sides[side].judge?.similarity ?? null,
      confidence: sides[side].judge?.confidence ?? null,
      elapsedMs: sides[side].telemetry.elapsedMs,
    });
    const judgePick = judgeWinner(score("a"), score("b"));
    const final = finalWinner(judgePick, { a: 0, b: 0 }, { a: sides.a.dnf, b: sides.b.dnf });
    const match: MatchRecord = {
      id,
      createdAt: now - (replays.length - index) * 60_000,
      eventName: target,
      source: "seed",
      prompt: replay.prompt,
      promptKind: replay.promptKind,
      attract: false,
      a: sides.a,
      b: sides.b,
      votes: { a: 0, b: 0, voters: 0 },
      judgeWinner: judgePick,
      winner: final.winner,
      decidedBy: final.decidedBy,
    };
    const images: Partial<Record<Side, Buffer>> = {};
    if (pngs[0]) images.a = pngs[0];
    if (pngs[1]) images.b = pngs[1];
    entries.push({ match, images });
  }
  // One transaction. A recording another process stored in the meantime is skipped inside it.
  return entries.length === 0 ? 0 : store.insertMatches(entries);
}
