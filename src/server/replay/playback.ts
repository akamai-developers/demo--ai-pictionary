/**
 * Plays a recorded side back as a DrawDelta stream, on the recorded
 * schedule. The side runner reads it exactly like a live stream.
 */

import { ARENA_TIMINGS } from "@config/arena";
import { ManualClock, sleep, type Clock } from "@/server/clock";
import type { DeltaStream } from "@/server/inference/draw";
import { runSide, type SideResult } from "@/server/inference/side";
import type { ReplaySide } from "./format";

/**
 * Yields each recorded piece at its recorded time after the call, then a
 * last delta with the final token count when the side ended. `speed` above
 * 1 plays faster. Aborting `signal` ends the stream at once.
 */
export function replayDeltas(side: ReplaySide, clock: Clock, signal: AbortSignal, speed = 1): DeltaStream {
  const rate = speed > 0 ? speed : 1;
  return (async function* () {
    const start = clock.now();
    const waitUntil = async (t: number) => {
      const wait = start + t / rate - clock.now();
      if (wait > 0) await sleep(clock, wait, signal);
    };
    for (const [t, kind, text, tokens] of side.deltas) {
      await waitUntil(t);
      if (signal.aborted) return;
      yield kind === "r" ? { reasoning: text, tokens } : { content: text, tokens };
    }
    await waitUntil(side.endMs);
    if (signal.aborted) return;
    yield { tokens: side.tokens, ...(side.finishReason ? { finishReason: side.finishReason } : {}) };
  })();
}

/**
 * Plays a recorded side through the side runner and SVG engine on a clock
 * of its own, as fast as the CPU allows (a few milliseconds), and returns
 * the finished side: the same drawing and telemetry the booth shows when it
 * plays the recording in real time. Used to seed the board on first launch.
 */
export async function playReplaySide(side: ReplaySide, idPrefix: string, redact?: RegExp): Promise<SideResult> {
  const clock = new ManualClock();
  const running = runSide({
    side: "a",
    open: (signal) => Promise.resolve(replayDeltas(side, clock, signal)),
    idPrefix,
    redact,
    clock,
    firstTokenTimeoutMs: ARENA_TIMINGS.drawCapMs,
    deadline: clock.now() + ARENA_TIMINGS.drawCapMs,
  });
  await clock.runAll(ARENA_TIMINGS.drawCapMs * 2);
  return running;
}
