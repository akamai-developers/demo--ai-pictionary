/**
 * Scripted delta streams on a ManualClock, for side runner tests.
 */

import { sleep, type ManualClock } from "@/server/clock";
import type { DeltaStream, DrawDelta } from "@/server/inference/draw";

export interface Step {
  /** Clock time after the request starts. */
  at: number;
  delta?: DrawDelta;
  /** Throw this instead of yielding. */
  error?: Error;
}

export interface ScriptOptions {
  /** Time before `open` resolves (response headers). */
  connectMs?: number;
  /** Fail `open` itself with this error. */
  openError?: Error;
  /** After the last step, wait for the abort instead of ending. */
  hang?: boolean;
}

export interface Script {
  open: (signal: AbortSignal) => Promise<DeltaStream>;
  /** True once the runner aborted the request. */
  readonly aborted: boolean;
  /** Clock time after the start at which the request was aborted. */
  readonly abortedAt: number | null;
}

export function script(clock: ManualClock, steps: Step[], options: ScriptOptions = {}): Script {
  let abortedAt: number | null = null;
  let start = 0;
  const state = {
    get aborted() {
      return abortedAt !== null;
    },
    get abortedAt() {
      return abortedAt;
    },
    open: async (signal: AbortSignal): Promise<DeltaStream> => {
      start = clock.now();
      signal.addEventListener("abort", () => (abortedAt = clock.now() - start), { once: true });
      if (options.connectMs) await sleep(clock, options.connectMs, signal);
      if (options.openError) throw options.openError;
      return (async function* () {
        for (const step of steps) {
          const wait = start + step.at - clock.now();
          if (wait > 0) await sleep(clock, wait, signal);
          if (signal.aborted) return;
          if (step.error) throw step.error;
          if (step.delta) yield step.delta;
        }
        if (options.hang) {
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      })();
    },
  };
  return state;
}

/** Content pieces, one every `everyMs`, starting at `from`, each with a running token count. */
export function contentSteps(pieces: string[], from = 100, everyMs = 50, tokensPerPiece: number | null = 1): Step[] {
  return pieces.map((content, i) => ({
    at: from + i * everyMs,
    delta: tokensPerPiece === null ? { content } : { content, tokens: (i + 1) * tokensPerPiece },
  }));
}

export const SIMPLE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">',
  '<rect width="400" height="400" fill="#bde"/>',
  '<circle cx="200" cy="200" r="80" fill="orange" stroke="#222" stroke-width="4"/>',
  "</svg>",
];
