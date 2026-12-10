/**
 * Arena tests run on a ManualClock with an in-memory store and a fake
 * rasterizer, so a full match takes milliseconds and nothing touches the
 * network or the disk.
 */

import path from "node:path";
import { Arena, type ArenaOptions } from "@/server/arena/arena";
import { ManualClock } from "@/server/clock";
import { loadReplays, parseReplay, type ReplayFile } from "@/server/replay/format";
import { ArenaStore } from "@/server/store";
import { applyEvent, initialArenaState } from "@/shared/arena-state";
import type { ArenaEvent, ArenaEventType, ArenaState, ClientRole, Phase } from "@/shared/protocol";

export const REPLAYS: ReplayFile[] = loadReplays(path.resolve(__dirname, "../../replays")).replays;

/** Stands in for resvg: a small buffer that says which drawing it came from. */
export const fakeRasterize = async (svg: string): Promise<Buffer> => Buffer.from(`PNG ${svg.length}`);

/** Small seeded generator, so model pairs and decks repeat between runs. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

export interface TestArena {
  arena: Arena;
  clock: ManualClock;
  store: ArenaStore;
  logs: string[];
}

export async function makeArena(options: Partial<ArenaOptions> = {}): Promise<TestArena> {
  const clock = (options.clock as ManualClock | undefined) ?? new ManualClock();
  const logs: string[] = [];
  const store = options.store ?? ArenaStore.memory();
  const arena = new Arena({
    eventName: "test",
    visionModelId: "gemma-4-26b-a4b-it",
    mode: "replay",
    modeReason: "demo-mode",
    client: null,
    replays: REPLAYS,
    random: seeded(42),
    rasterize: fakeRasterize,
    log: (message) => logs.push(message),
    // Tests that want the start-up GET /models ask for it.
    probeOnStart: false,
    autoPlay: true,
    ...options,
    timings: { countdownMs: 0, ...options.timings },
    store: options.store === null ? null : store,
    clock,
  });
  await arena.start();
  return { arena, clock, store, logs };
}

export interface Watcher {
  role: ClientRole;
  events: ArenaEvent[];
  /** State built from every event received, as a client would. */
  state: ArenaState;
  /** Every phase event with the server time it was sent. */
  phases: { phase: Phase; now: number; matchId: string | null; endsAt: number | null }[];
  of<T extends ArenaEventType>(type: T): Extract<ArenaEvent, { type: T }>[];
  unsubscribe(): void;
}

export function watch(arena: Arena, role: ClientRole = "booth"): Watcher {
  const watcher: Watcher = {
    role,
    events: [],
    state: initialArenaState(),
    phases: [],
    of<T extends ArenaEventType>(type: T) {
      return watcher.events.filter((event): event is Extract<ArenaEvent, { type: T }> => event.type === type);
    },
    unsubscribe: () => undefined,
  };
  watcher.unsubscribe = arena.subscribe(role, (event) => {
    watcher.events.push(event);
    watcher.state = applyEvent(watcher.state, event);
    if (event.type === "phase") watcher.phases.push({ phase: event.phase, now: event.now, matchId: event.matchId, endsAt: event.endsAt });
  });
  return watcher;
}

/** Moves the clock in small steps until `done()` holds. Throws after `maxMs` of clock time. */
export async function runUntil(clock: ManualClock, done: () => boolean, maxMs = 300_000, stepMs = 50): Promise<number> {
  let elapsed = 0;
  while (!done()) {
    if (elapsed >= maxMs) throw new Error(`Condition not met after ${maxMs} ms of clock time`);
    await clock.advance(stepMs);
    elapsed += stepMs;
  }
  return elapsed;
}

/** Runs until the watcher has seen `count` matches end (a phase event after their gallery phase). */
export async function runMatches(clock: ManualClock, watcher: Watcher, count = 1, maxMs = 600_000): Promise<void> {
  const ended = () => {
    let seen = 0;
    for (let i = 0; i < watcher.phases.length - 1; i++) {
      if (watcher.phases[i].phase === "gallery") seen += 1;
    }
    return seen >= count;
  };
  await runUntil(clock, ended, maxMs);
}

/** The phases after the watcher subscribed, in order. */
export function phaseNames(watcher: Watcher): Phase[] {
  return watcher.phases.map((entry) => entry.phase);
}

export const DRAWING = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">',
  '<rect width="400" height="400" fill="#9cf"/>',
  '<ellipse cx="200" cy="220" rx="120" ry="80" fill="#e66" stroke="#222" stroke-width="4"/>',
  '<circle cx="170" cy="200" r="10" fill="#222"/>',
  "</svg>",
];

export interface SyntheticSide {
  modelId: string;
  /** Raw embedding score of the recorded guess. 0.69 and up is a MATCH. */
  raw?: number;
  confidence?: number;
  guess?: string;
  /** Prose instead of a drawing: the side did not finish. */
  dnf?: boolean;
  /** When the drawing ends, ms after the request. */
  endMs?: number;
}

/** A recording with a known outcome, for vote and DNF tests. */
export function syntheticReplay(id: string, prompt: string, a: SyntheticSide, b: SyntheticSide): ReplayFile {
  const side = (spec: SyntheticSide) => {
    const endMs = spec.endMs ?? 2_000;
    const deltas: [number, "r" | "c", string, number][] = spec.dnf
      ? [[100, "c", "I would rather not draw that.", 8]]
      : [
          [100, "r", "Plan: a fish. ", 4],
          [400, "c", DRAWING.slice(0, 2).join(""), 30],
          [Math.max(500, endMs - 100), "c", DRAWING.slice(2).join(""), 60],
        ];
    return {
      modelId: spec.modelId,
      endMs,
      end: spec.dnf ? "finished" : "complete",
      finishReason: "stop",
      tokens: spec.dnf ? 8 : 60,
      judge: spec.dnf
        ? null
        : { guess: spec.guess ?? "a red fish", confidence: spec.confidence ?? 60, raw: spec.raw ?? 0.8, scorer: "embedding", ms: 400 },
      deltas,
    };
  };
  return parseReplay({
    version: 1,
    id,
    recordedAt: "2026-11-25T00:00:00.000Z",
    promptVersion: 1,
    prompt,
    promptKind: "card",
    sides: { a: side(a), b: side(b) },
  });
}

/** Side A's guess is a clear MATCH, side B's a clear MISS: the judge picks A. */
export const A_WINS = syntheticReplay(
  "a-wins",
  "A pelican riding a bicycle",
  { modelId: "gpt-oss-120b", raw: 0.85, guess: "pelican on a bike", confidence: 80 },
  { modelId: "kimi-k3", raw: 0.6, guess: "a red cloud", confidence: 40 },
);
