/**
 * Dev scenes: freeze the arena in any phase of a recorded match, so every
 * state of the booth screen can be looked at and captured on demand
 * (npm run shots, the browser tests).
 *
 * Off unless DEV_SCENES=1, and never in a production build. With it on,
 * the arena runs on a DevClock: normal time until a scene pauses it, then
 * time moves only when a scene steps it. Pausing freezes a replay
 * mid-stroke, because the side runner and the playback read the same clock.
 */

import { z } from "zod";
import { getModel } from "@config/models";
import type { Clock, TimerHandle } from "@/server/clock";
import { updateElo } from "@/server/elo";
import type { ReplayFile, ReplaySide } from "@/server/replay/format";
import { PHASES, type ArenaMode, type LeaderboardRow, type Phase, type RevealResult, type Side } from "@/shared/protocol";
import type { Arena } from "./arena";

/**
 * False in every production build. `next build` replaces this exact
 * expression with a constant. Keep it written out: read through a variable
 * (as `env.NODE_ENV` below is), NODE_ENV is whatever the shell that starts
 * the server says, and `NODE_ENV=test npm start` would open the scene route
 * on a booth.
 */
const DEV_BUILD = process.env.NODE_ENV !== "production";

/** True only for `next dev` (or tests) started with DEV_SCENES=1. */
export function devScenesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return DEV_BUILD && env.NODE_ENV !== "production" && env.DEV_SCENES === "1";
}

interface DevTimer {
  at: number;
  callback: () => void;
  real: ReturnType<typeof setTimeout> | null;
}

/** Lets pending promise callbacks run, including ones queued by those callbacks. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Real time that can stop. Running, it is wall time minus the time spent
 * paused, and timers are real timers. Paused, `now()` stands still, no
 * timer fires, and `advance` steps time forward like a ManualClock.
 */
export class DevClock implements Clock {
  private offset = 0;
  private frozenAt: number | null = null;
  private nextId = 1;
  private readonly timers = new Map<number, DevTimer>();

  now(): number {
    return this.frozenAt ?? Date.now() - this.offset;
  }

  setTimeout(callback: () => void, ms: number): TimerHandle {
    const id = this.nextId++;
    const timer: DevTimer = { at: this.now() + Math.max(0, ms), callback, real: null };
    this.timers.set(id, timer);
    if (this.frozenAt === null) this.arm(id, timer);
    return id;
  }

  clearTimeout(handle: TimerHandle): void {
    const timer = this.timers.get(handle as number);
    if (!timer) return;
    if (timer.real !== null) clearTimeout(timer.real);
    this.timers.delete(handle as number);
  }

  get paused(): boolean {
    return this.frozenAt !== null;
  }

  /** Timers waiting to fire. */
  get pending(): number {
    return this.timers.size;
  }

  pause(): void {
    if (this.frozenAt !== null) return;
    this.frozenAt = this.now();
    for (const timer of this.timers.values()) {
      if (timer.real !== null) clearTimeout(timer.real);
      timer.real = null;
    }
  }

  /** Time runs again from where it stopped. Waiting timers keep their remaining time. */
  resume(): void {
    if (this.frozenAt === null) return;
    this.offset = Date.now() - this.frozenAt;
    this.frozenAt = null;
    for (const [id, timer] of this.timers) this.arm(id, timer);
  }

  /** Paused only: moves time forward by `ms`, firing every timer that falls due, in order. */
  async advance(ms: number): Promise<void> {
    if (this.frozenAt === null) throw new Error("Pause the clock before advancing it.");
    const target = this.frozenAt + Math.max(0, ms);
    await settle();
    for (;;) {
      const due = this.nextDue(target);
      if (!due) break;
      const [id, timer] = due;
      this.timers.delete(id);
      this.frozenAt = Math.max(this.frozenAt ?? timer.at, timer.at);
      timer.callback();
      await settle();
    }
    this.frozenAt = Math.max(this.frozenAt ?? target, target);
    await settle();
  }

  private arm(id: number, timer: DevTimer): void {
    timer.real = setTimeout(
      () => {
        if (this.timers.get(id) !== timer) return;
        this.timers.delete(id);
        timer.callback();
      },
      Math.max(0, timer.at - this.now()),
    );
  }

  private nextDue(limit: number): [number, DevTimer] | undefined {
    let best: [number, DevTimer] | undefined;
    for (const entry of this.timers) {
      const [id, timer] = entry;
      if (timer.at > limit) continue;
      if (!best || timer.at < best[1].at || (timer.at === best[1].at && id < best[0])) best = entry;
    }
    return best;
  }
}

const CLOCK_KEY = Symbol.for("ai-pictionary.dev-clock");

/** The process-wide DevClock. The arena uses it when dev scenes are on. */
export function getDevClock(): DevClock {
  const holder = globalThis as { [CLOCK_KEY]?: DevClock };
  holder[CLOCK_KEY] ??= new DevClock();
  return holder[CLOCK_KEY];
}

const FROZEN_PHASES = PHASES.filter((phase) => phase !== "pick") as [Exclude<Phase, "pick">, ...Exclude<Phase, "pick">[]];

/**
 * One scene request.
 * - `freeze`: play a recording (`replayId`, default the first) and stop the
 *   clock `atMs` into `phase`. `attract` plays it as an attract match.
 *   `dnf` makes that side reason and never draw, to show the
 *   did-not-finish state. `queue` lines up card picks behind it.
 * - `pick`: end any match, open the picker, and stop the clock so attract
 *   mode does not start.
 * - `play`: play a recording in real time.
 * - `resume`: let time run again.
 *
 * `mode` switches the arena to live or replay first, as the operator panel
 * would. Live needs an API key; without one the arena stays in replay.
 * Scenes always play recordings, whatever the mode.
 *
 * For the end of a match, a freeze can also take:
 * - `votes`: votes cast as soon as the vote opens, as if from other
 *   machines, so they do not end the vote the way the booth's own tap does.
 * - `board: "shift"`: at the reveal, the leaderboard updates as it would
 *   after a live match (Elo, wins, losses), so rank changes show in replay
 *   mode. Nothing is stored; the next scene puts the real board back.
 */
const mode = z.enum(["live", "replay"]).optional();

export const sceneSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("freeze"),
    replayId: z.string().max(80).optional(),
    phase: z.enum(FROZEN_PHASES),
    atMs: z.number().int().min(0).max(120_000).optional(),
    attract: z.boolean().optional(),
    dnf: z.enum(["a", "b"]).optional(),
    /** Card ids picked from other devices while the match runs, so the queue shows. */
    queue: z.array(z.string().max(64)).max(5).optional(),
    votes: z.object({ a: z.number().int().min(0).max(25), b: z.number().int().min(0).max(25) }).optional(),
    board: z.literal("shift").optional(),
    mode,
  }),
  z.object({ action: z.literal("pick"), mode }),
  z.object({ action: z.literal("play"), replayId: z.string().max(80).optional(), attract: z.boolean().optional(), mode }),
  z.object({ action: z.literal("resume") }),
]);

export type SceneRequest = z.infer<typeof sceneSchema>;

export type SceneResult =
  | { ok: true; matchId: string | null; phase: Phase; mode: ArenaMode; paused: boolean; now: number }
  | { ok: false; error: string };

/** How far into a phase a frozen scene stops when the request gives no `atMs`. */
const DEFAULT_AT_MS: Record<Exclude<Phase, "pick">, number> = {
  countdown: 0,
  draw: 5_000,
  judge: 1_500,
  vote: 3_000,
  reveal: 1_500,
  gallery: 1_000,
};

const STEP_MS = 50;
const LIMIT_MS = 180_000;

/** Reasoning for a side that thinks until its budget runs out. No model or maker names. */
const DNF_REASONING = [
  "The prompt asks for a drawing. Plan the canvas first: 400 by 400, light background. ",
  "Main subject in the middle, large. Simple shapes: ellipses for the body, paths for the limbs. ",
  "Outline everything in dark ink, stroke width around 4. Then the background: ground line, sky. ",
  "Check the proportions again. The head is too small, make it larger. Maybe add a shadow. ",
  "Wait, reconsider the pose. It should read from far away. Bold shapes, few details. ",
  "Colors: warm for the subject, cool for the sky. Now list every shape with its coordinates. ",
];

/** A copy of the recording where `side` reasons for a while and never draws. */
export function withoutDrawing(replay: ReplayFile, side: Side): ReplayFile {
  const deltas: ReplaySide["deltas"] = [];
  let tokens = 0;
  let t = 300;
  for (const line of DNF_REASONING) {
    for (const word of line.split(/(?<= )/)) {
      tokens += 2;
      deltas.push([t, "r", word, tokens]);
      t += 70;
    }
  }
  const broken: ReplaySide = { ...replay.sides[side], deltas, endMs: t + 400, end: "finished", finishReason: "length", tokens, judge: null };
  return { ...replay, sides: { ...replay.sides, [side]: broken } };
}

/**
 * The leaderboard after the revealed match, as a live result would make it:
 * Elo for the two models, a win and a loss, re-ranked. Ties keep their
 * current order.
 */
export function shiftedBoard(rows: readonly LeaderboardRow[], reveal: RevealResult): LeaderboardRow[] {
  const loserSide: Side = reveal.winner === "a" ? "b" : "a";
  const winnerId = reveal[reveal.winner].modelId;
  const loserId = reveal[loserSide].modelId;
  const winner = rows.find((row) => row.modelId === winnerId);
  const loser = rows.find((row) => row.modelId === loserId);
  if (!winner || !loser || winnerId === loserId) return [...rows];
  const rated = updateElo(winner.rating, loser.rating, 1);
  const round1 = (value: number) => Math.round(value * 10) / 10;
  const next = rows.map((row, order) => {
    if (row.modelId === winnerId) return { order, row: { ...row, rating: round1(rated.a), wins: row.wins + 1, matches: row.matches + 1 } };
    if (row.modelId === loserId) return { order, row: { ...row, rating: round1(rated.b), losses: row.losses + 1, matches: row.matches + 1 } };
    return { order, row };
  });
  next.sort((x, y) => y.row.rating - x.row.rating || y.row.wins - x.row.wins || x.order - y.order);
  return next.map(({ row }, index) => ({ ...row, rank: index + 1 }));
}

/** Who a scene's votes come from: not the booth, so the vote stays open and the tally can show. */
const SCENE_VOTER = { address: "dev-scene", trusted: false, wake: false };

function pickReplay(arena: Arena, replayId: string | undefined): ReplayFile | null {
  const recordings = arena.recordings;
  if (replayId === undefined) return recordings[0] ?? null;
  return recordings.find((replay) => replay.id === replayId) ?? null;
}

let queue: Promise<unknown> = Promise.resolve();

/** Runs one scene. Scenes run one at a time. */
export function runScene(arena: Arena, clock: DevClock, request: SceneRequest): Promise<SceneResult> {
  const run = queue.then(() => sceneNow(arena, clock, request));
  queue = run.catch(() => undefined);
  return run;
}

async function sceneNow(arena: Arena, clock: DevClock, request: SceneRequest): Promise<SceneResult> {
  const done = (): SceneResult => ({
    ok: true,
    matchId: arena.snapshot().match?.matchId ?? null,
    phase: arena.phase,
    mode: arena.mode,
    paused: clock.paused,
    now: clock.now(),
  });

  // A queued pick is a real pick: in live mode it would run a live match after this one, and during
  // an attract match it would replace the match the scene asked for. Refused before anything changes.
  if (request.action === "freeze" && request.queue?.length && ((request.mode ?? arena.mode) === "live" || request.attract)) {
    return { ok: false, error: "A queue needs replay mode and a match that is not an attract match." };
  }
  if (request.action !== "resume" && request.mode && request.mode !== arena.mode) arena.devSetMode(request.mode);

  switch (request.action) {
    case "resume":
      clock.resume();
      return done();

    case "pick":
      clock.pause();
      arena.devReset();
      await clock.advance(0);
      return done();

    case "play": {
      const replay = pickReplay(arena, request.replayId);
      if (!replay) return { ok: false, error: "No such recording." };
      clock.resume();
      if (!arena.devPlay(replay, { attract: request.attract })) return { ok: false, error: "Could not start the match." };
      return done();
    }

    case "freeze": {
      let replay = pickReplay(arena, request.replayId);
      if (!replay) return { ok: false, error: "No such recording." };
      if (!getModel(replay.sides.a.modelId) || !getModel(replay.sides.b.modelId)) return { ok: false, error: "The recording's models are not in the catalog." };
      if (request.dnf) replay = withoutDrawing(replay, request.dnf);
      clock.pause();
      const matchId = arena.devPlay(replay, { attract: request.attract, countdown: request.phase === "countdown" });
      if (!matchId) return { ok: false, error: "Could not start the match." };
      (request.queue ?? []).forEach((cardId, i) => arena.command({ type: "pick", deviceId: `dev-scene-queue-${i}`, cardId }));
      const atMs = request.atMs ?? DEFAULT_AT_MS[request.phase];
      const sameMatch = () => arena.snapshot().match?.matchId === matchId;

      if (request.phase === "draw") {
        // Stop at atMs, or earlier if the drawings finish first.
        for (let passed = 0; passed < atMs && arena.phase === "draw" && sameMatch(); passed += STEP_MS) {
          await clock.advance(Math.min(STEP_MS, atMs - passed));
        }
        return done();
      }

      // Phases come in PHASES order. Stop at the asked phase, or the first one after it.
      let voted = false;
      let shifted = false;
      const extras = () => {
        if (!sameMatch()) return;
        if (!voted && request.votes && arena.phase === "vote") {
          voted = true;
          const sides: Side[] = [...Array<Side>(request.votes.a).fill("a"), ...Array<Side>(request.votes.b).fill("b")];
          sides.forEach((side, i) => arena.command({ type: "vote", deviceId: `dev-scene-voter-${matchId}-${i}`, matchId, side }, { sender: SCENE_VOTER }));
        }
        if (!shifted && request.board === "shift" && arena.snapshot().match?.reveal) shifted = arena.devShiftBoard();
      };
      const before = () => PHASES.indexOf(arena.phase) < PHASES.indexOf(request.phase);
      let passed = 0;
      while (before() && sameMatch() && passed < LIMIT_MS) {
        await clock.advance(STEP_MS);
        passed += STEP_MS;
        extras();
      }
      extras();
      // A phase can be skipped (no vote when a side did not finish). Stop where the match is.
      // In steps, and no further than this phase of this match: one long jump would run on
      // through the next match and everything its timers start.
      for (let into = 0; into < atMs && arena.phase === request.phase && sameMatch(); into += STEP_MS) {
        await clock.advance(Math.min(STEP_MS, atMs - into));
      }
      extras();
      return done();
    }
  }
}
