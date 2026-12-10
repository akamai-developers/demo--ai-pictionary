/**
 * npm run render:replays
 *
 * Plays every file in replays/ through the same side runner and SVG engine
 * the booth uses, on a fast clock, and writes screenshots/replays/contact.png
 * with both drawings of each match, the timings, and the judge's guesses.
 * Prints one line per match. No network.
 *
 * Use it after recording new matches, or after changing the engine, to see
 * what replay mode will show.
 */

import fs from "node:fs";
import path from "node:path";
import { ARENA_TIMINGS } from "@config/arena";
import { ManualClock } from "@/server/clock";
import { scoreFromRaw } from "@/server/inference/score";
import { runSide } from "@/server/inference/side";
import { loadReplays } from "@/server/replay/format";
import { replayDeltas } from "@/server/replay/playback";
import { rasterize } from "@/server/svg/raster";
import { blindRedactor } from "@/server/svg/redact";
import { seconds, writeContactSheet, type Tile } from "./lib/cli";

async function main(): Promise<void> {
  const { replays, rejected } = loadReplays();
  for (const { file, reason } of rejected) console.log(`Skipped ${file}: ${reason}`);
  const outDir = path.resolve("screenshots/replays");
  fs.mkdirSync(outDir, { recursive: true });
  const redact = blindRedactor();
  const rows: Tile[][] = [];

  for (const replay of replays) {
    const row: Tile[] = [];
    const parts: string[] = [];
    for (const side of ["a", "b"] as const) {
      const recorded = replay.sides[side];
      const clock = new ManualClock();
      const running = runSide({
        side,
        open: (signal) => Promise.resolve(replayDeltas(recorded, clock, signal)),
        idPrefix: `${replay.id}-${side}`,
        redact,
        clock,
        firstTokenTimeoutMs: ARENA_TIMINGS.firstTokenTimeoutMs,
        deadline: clock.now() + ARENA_TIMINGS.drawCapMs,
      });
      await clock.runAll();
      const result = await running;
      const png = result.status === "done" ? await rasterize(result.svg, { width: 400 }) : null;
      if (png) fs.writeFileSync(path.join(outDir, `${replay.id}-${side}.png`), png);
      const judge = recorded.judge;
      const score = judge ? scoreFromRaw(judge.raw, judge.scorer) : null;
      const verdict = score ? `${score.match ? "MATCH" : "MISS"} ${Math.round(score.similarity * 100)}%` : "not judged";
      const t = result.telemetry;
      row.push({
        png,
        empty: result.end,
        lines: [
          `${side.toUpperCase()} ${recorded.modelId}${side === "a" ? `  [${replay.id}]` : ""}`,
          `${seconds(t.elapsedMs)} ${t.tokens} tok ${result.stats.shapes} shapes`,
          `${verdict} "${judge?.guess ?? ""}"`,
        ],
      });
      parts.push(`${side.toUpperCase()} ${recorded.modelId} ${seconds(t.elapsedMs)} ${verdict}`);
    }
    rows.push(row);
    console.log(`${replay.id.padEnd(20)} "${replay.prompt}"  ${parts.join("  |  ")}`);
  }

  // Two matches per row.
  const paired: Tile[][] = [];
  for (let i = 0; i < rows.length; i += 2) paired.push([...rows[i], ...(rows[i + 1] ?? [])]);
  writeContactSheet(path.join(outDir, "contact.png"), paired, 300);
  console.log(`\nWrote ${replays.length} replays to ${path.relative(process.cwd(), outDir)}/contact.png`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
