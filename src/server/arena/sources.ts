/**
 * Where a match's drawings and guesses come from.
 *
 * The arena runs every match the same way, phase by phase. A MatchSource
 * fills in two of the phases: `draw` streams both sides, `judge` guesses
 * each finished drawing. LiveSource calls the inference API. ReplaySource
 * plays a recorded match from replays/ through the same side runner and
 * SVG engine, on the recorded schedule. Clients cannot tell them apart.
 */

import { ARENA_TIMINGS, JUDGE } from "@config/arena";
import { drawModels, getModel, type AkamaiModel } from "@config/models";
import { sleep, type Clock } from "@/server/clock";
import type { InferenceClient } from "@/server/inference/client";
import { cleanGuess, NO_GUESS } from "@/server/inference/judge";
import { drawLiveSide, judgeSides } from "@/server/inference/match";
import { scoreFromRaw } from "@/server/inference/score";
import { runSide, type DrawEvent, type SideResult } from "@/server/inference/side";
import type { ReplayFile, ReplayJudge } from "@/server/replay/format";
import { replayDeltas } from "@/server/replay/playback";
import type { RasterOptions } from "@/server/svg/raster";
import { redactText } from "@/server/svg/redact";
import { SIDES, type ArenaMode, type JudgeResult, type PromptKind, type Side } from "@/shared/protocol";

export type Rasterizer = (svg: string, options?: RasterOptions) => Promise<Buffer>;

/** What a match was asked to draw, and who asked. */
export interface PromptRequest {
  prompt: string;
  kind: PromptKind;
  attract: boolean;
  /** Ticket for the device that asked. Null for attract matches. */
  ticket: string | null;
  /** Device that asked, for the one-prompt-per-device queue rule. Never sent to clients. */
  deviceId: string | null;
}

export interface MatchPlan {
  /** What the headline shows. A replay can only show its own prompt. */
  prompt: string;
  models: Record<Side, AkamaiModel>;
  /** The recording, for replay matches. */
  replay: ReplayFile | null;
}

export interface DrawnSide {
  /** The model that drew it. A live retry can differ from the plan. */
  model: AkamaiModel;
  result: SideResult;
}

export type DrawOutcome =
  | { ok: true; sides: Record<Side, DrawnSide> }
  /** The live API failed. The arena runs the match from a recording instead. */
  | { ok: false; reason: string };

export interface DrawContext {
  matchId: string;
  clock: Clock;
  /** Clock time of the draw cap. */
  deadline: number;
  signal: AbortSignal;
  redact: RegExp;
  emit: (event: DrawEvent) => void;
  /** False when there is no recording to fall back to. A side that never answers then did not finish. */
  canFallBack: boolean;
  /**
   * Called when a call failed in a way that says the API is down (a stream
   * that died on a network error, both streams going silent at once). The
   * match goes on with what it has; the arena plays the next one from a
   * recording.
   */
  onApiDown?: (reason: string) => void;
}

export interface JudgeContext {
  clock: Clock;
  signal: AbortSignal;
  redact: RegExp;
  /** As in DrawContext: a judge call failed because the API is down. */
  onApiDown?: (reason: string) => void;
}

export interface MatchSource {
  readonly kind: ArenaMode;
  /** Chooses the models (live) or the recording (replay). Null when it cannot run a match. */
  plan(request: PromptRequest): MatchPlan | null;
  draw(plan: MatchPlan, ctx: DrawContext): Promise<DrawOutcome>;
  /** A guess for every side that finished, null for a side that did not. Never throws. */
  judge(plan: MatchPlan, sides: Record<Side, DrawnSide>, ctx: JudgeContext): Promise<Record<Side, JudgeResult | null>>;
}

/** What the bubble shows when the judge could not be reached. */
export const NO_GUESS_RESULT: JudgeResult = { guess: NO_GUESS, confidence: 0, similarity: 0, match: false };

const other = (side: Side): Side => (side === "a" ? "b" : "a");

function pickOne<T>(items: readonly T[], random: () => number): T {
  return items[Math.min(items.length - 1, Math.floor(random() * items.length))];
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * A model to retry a side with: not the one that failed, not the other
 * side's. Fast-tier models first, because the retry starts late and has
 * less of the draw cap left.
 */
export function retryModel(pool: readonly AkamaiModel[], exclude: readonly string[], random: () => number): AkamaiModel | null {
  const candidates = pool.filter((model) => !exclude.includes(model.id));
  if (candidates.length === 0) return null;
  const fast = candidates.filter((model) => model.tier === "fast");
  return pickOne(fast.length > 0 ? fast : candidates, random);
}

/**
 * Failures that mean the whole API is unusable right now, so a retry with
 * another model would fail the same way: rate limit, bad key, no network.
 */
export function isApiDown(error: string | null): boolean {
  if (!error) return false;
  return /^HTTP (401|403|429)\b/.test(error) || error === "connection error";
}

export interface LiveSourceOptions {
  client: InferenceClient;
  judgeModelId: string;
  random: () => number;
  rasterize: Rasterizer;
  log: (message: string) => void;
  retryMinMs?: number;
}

export class LiveSource implements MatchSource {
  readonly kind = "live" as const;
  private readonly artists = drawModels();
  private deck: AkamaiModel[] = [];

  constructor(private readonly options: LiveSourceOptions) {}

  /** An odd pool can start a fresh deck between A and B. Keep the two sides distinct. */
  private nextArtist(exclude?: AkamaiModel): AkamaiModel {
    if (!this.deck.length) this.deck = shuffled(this.artists, this.options.random);
    const index = this.deck.findIndex((model) => model.id !== exclude?.id);
    return this.deck.splice(index, 1)[0];
  }

  plan(request: PromptRequest): MatchPlan | null {
    if (this.artists.length < 2) return null;
    const a = this.nextArtist();
    return { prompt: request.prompt, models: { a, b: this.nextArtist(a) }, replay: null };
  }

  /**
   * Both sides at once. A side with no token of any kind in time is retried
   * once per match with another model. A second side that never answers, a
   * rate limit, a bad key, or no network ends the attempt: the arena then
   * plays a recording. Reasoning tokens count as an answer.
   */
  async draw(plan: MatchPlan, ctx: DrawContext): Promise<DrawOutcome> {
    const { client, log } = this.options;
    const retryMinMs = this.options.retryMinMs ?? ARENA_TIMINGS.retryMinMs;
    const controller = new AbortController();
    const stop = () => controller.abort();
    if (ctx.signal.aborted) controller.abort();
    else ctx.signal.addEventListener("abort", stop, { once: true });

    const models = { ...plan.models };
    let retries = 1;
    let failure: string | null = null;

    const runOne = async (side: Side): Promise<DrawnSide> => {
      const sideStart = ctx.clock.now();
      for (;;) {
        const model = models[side];
        // A retry keeps the side's timer running from the first attempt.
        const offset = ctx.clock.now() - sideStart;
        const { result } = await drawLiveSide({
          client,
          model,
          prompt: plan.prompt,
          side,
          idPrefix: `${ctx.matchId}-${side}`,
          clock: ctx.clock,
          deadline: ctx.deadline,
          signal: controller.signal,
          redact: ctx.redact,
          onEvent: (event) => {
            if (controller.signal.aborted) return;
            ctx.emit(event.type === "draw.telemetry" && offset > 0 ? { ...event, elapsedMs: event.elapsedMs + offset } : event);
          },
        });
        if (result.end !== "no-response" || controller.signal.aborted) return { model, result };

        const why = result.error ?? "no token in time";
        const spare = isApiDown(result.error) ? null : retryModel(drawModels(), [model.id, models[other(side)].id], this.options.random);
        if (spare && retries > 0 && ctx.deadline - ctx.clock.now() >= retryMinMs) {
          retries -= 1;
          log(`Side ${side}: ${model.id} did not answer (${why}). Retrying with ${spare.id}.`);
          models[side] = spare;
          continue;
        }
        if (ctx.canFallBack) {
          failure ??= `${model.id} did not answer (${why})`;
          controller.abort();
        } else {
          log(`Side ${side}: ${model.id} did not answer (${why}). No recording to fall back on; the side did not finish.`);
          ctx.emit({ type: "draw.status", side, status: "dnf" });
        }
        return { model, result };
      }
    };

    try {
      const [a, b] = await Promise.all(SIDES.map(runOne));
      if (failure !== null && !ctx.signal.aborted) return { ok: false, reason: failure };
      if (!ctx.signal.aborted) {
        const down = apiDownReason({ a, b });
        if (down) ctx.onApiDown?.(down);
      }
      return { ok: true, sides: { a, b } };
    } finally {
      ctx.signal.removeEventListener("abort", stop);
    }
  }

  async judge(plan: MatchPlan, sides: Record<Side, DrawnSide>, ctx: JudgeContext): Promise<Record<Side, JudgeResult | null>> {
    const { client, judgeModelId, rasterize, log } = this.options;
    const pngs = await Promise.all(
      SIDES.map(async (side) => {
        const { result } = sides[side];
        if (result.status !== "done") return null;
        try {
          return await rasterize(result.svg, { width: JUDGE.imageSize });
        } catch (error) {
          log(`Side ${side}: could not render the drawing for the judge (${error instanceof Error ? error.message : "unknown error"}).`);
          return null;
        }
      }),
    );
    const judged = await judgeSides(client, judgeModelId, plan.prompt, { a: pngs[0], b: pngs[1] }, ctx.signal, ctx.redact);
    const out: Record<Side, JudgeResult | null> = { a: null, b: null };
    let down: string | null = null;
    for (const side of SIDES) {
      if (sides[side].result.status !== "done") continue;
      const call = judged[side];
      if (call?.error && !ctx.signal.aborted) {
        log(`Side ${side}: judge call failed (${call.error}).`);
        // The judge is a fast model with a 12 s limit: a timeout means the API is in trouble too.
        if (isApiDown(call.error) || call.error === "timeout") down ??= `the judge call failed (${call.error})`;
      }
      out[side] = call
        ? { guess: call.guess, confidence: call.confidence, similarity: call.score?.similarity ?? 0, match: call.score?.match ?? false }
        : NO_GUESS_RESULT;
    }
    if (down && !ctx.signal.aborted) ctx.onApiDown?.(down);
    return out;
  }
}

/**
 * Why a finished draw says the API is down, or null. A stream that died on
 * a network error, a rate limit, or a bad key kept what it drew, but the
 * next request would fail the same way. Both streams going silent at once
 * is the network, not two slow models.
 */
export function apiDownReason(sides: Record<Side, DrawnSide>): string | null {
  for (const side of SIDES) {
    const { model, result } = sides[side];
    if (result.end === "error" && isApiDown(result.error)) return `${model.id} failed mid-stream (${result.error})`;
  }
  if (sides.a.result.end === "stalled" && sides.b.result.end === "stalled") return "both streams went silent";
  return null;
}

/** A recorded guess, scored with the current threshold and redacted again: replay files are untrusted. */
export function recordedJudgeResult(judge: ReplayJudge | null, redact: RegExp): JudgeResult {
  if (!judge) return NO_GUESS_RESULT;
  const score = scoreFromRaw(judge.raw, judge.scorer);
  // The same cleaning a live guess gets: names out, one line of plain text, cut to length.
  const guess = cleanGuess(redactText(judge.guess, redact));
  return {
    guess: guess || NO_GUESS,
    confidence: Math.round(Math.min(100, Math.max(0, judge.confidence))),
    similarity: score.similarity,
    match: score.match,
  };
}

/** Time a live match spends on the embedding call after the judge answers. Replays wait this long too. */
const REPLAY_SCORE_MS = 250;

/** Recordings whose two models are distinct drawing models in the catalog. */
export function usableReplays(replays: readonly ReplayFile[]): { usable: ReplayFile[]; skipped: string[] } {
  const usable: ReplayFile[] = [];
  const skipped: string[] = [];
  for (const replay of replays) {
    const a = getModel(replay.sides.a.modelId);
    const b = getModel(replay.sides.b.modelId);
    if (a?.capabilities.includes("draw") && b?.capabilities.includes("draw") && a.id !== b.id) usable.push(replay);
    else skipped.push(replay.id);
  }
  return { usable, skipped };
}

function samePrompt(a: string, b: string): boolean {
  const norm = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return norm(a) === norm(b);
}

export class ReplaySource implements MatchSource {
  readonly kind = "replay" as const;
  private deck: ReplayFile[] = [];
  private lastId: string | null = null;

  /** Pass recordings that passed `usableReplays`. */
  constructor(
    private readonly replays: readonly ReplayFile[],
    private readonly random: () => number,
  ) {}

  get size(): number {
    return this.replays.length;
  }

  /** Every prompt with a recording, once each. */
  get prompts(): string[] {
    return [...new Set(this.replays.map((replay) => replay.prompt))];
  }

  plan(request: PromptRequest): MatchPlan | null {
    const replay = this.choose(request.attract ? null : request.prompt);
    if (!replay) return null;
    const a = getModel(replay.sides.a.modelId);
    const b = getModel(replay.sides.b.modelId);
    if (!a || !b) return null;
    return { prompt: replay.prompt, models: { a, b }, replay };
  }

  /**
   * A recording of the asked prompt when there is one. Otherwise the next
   * one from a shuffled deck, so every recording plays before any repeats.
   */
  private choose(prompt: string | null): ReplayFile | null {
    if (this.replays.length === 0) return null;
    if (prompt !== null) {
      const matches = this.replays.filter((replay) => samePrompt(replay.prompt, prompt));
      if (matches.length > 0) {
        const pick = pickOne(matches, this.random);
        this.deck = this.deck.filter((replay) => replay !== pick);
        this.lastId = pick.id;
        return pick;
      }
    }
    if (this.deck.length === 0) {
      this.deck = shuffled(this.replays, this.random);
      // Never the same recording twice in a row across a reshuffle.
      if (this.deck.length > 1 && this.deck[0].id === this.lastId) this.deck.push(this.deck.shift()!);
    }
    const next = this.deck.shift()!;
    this.lastId = next.id;
    return next;
  }

  async draw(plan: MatchPlan, ctx: DrawContext): Promise<DrawOutcome> {
    const replay = plan.replay;
    if (!replay) return { ok: false, reason: "no recording in the plan" };
    const results = await Promise.all(
      SIDES.map(async (side): Promise<DrawnSide> => {
        const result = await runSide({
          side,
          open: (signal) => Promise.resolve(replayDeltas(replay.sides[side], ctx.clock, signal)),
          idPrefix: `${ctx.matchId}-${side}`,
          redact: ctx.redact,
          clock: ctx.clock,
          // A recording cannot be slow to start. The draw cap still applies.
          firstTokenTimeoutMs: ARENA_TIMINGS.drawCapMs,
          deadline: ctx.deadline,
          signal: ctx.signal,
          onEvent: ctx.emit,
        });
        // A broken recording that never sends a token did not finish.
        if (result.end === "no-response" && !ctx.signal.aborted) ctx.emit({ type: "draw.status", side, status: "dnf" });
        return { model: plan.models[side], result };
      }),
    );
    return { ok: true, sides: { a: results[0], b: results[1] } };
  }

  /** The recorded guesses, shown after the recorded judge time so the beat feels the same as live. */
  async judge(plan: MatchPlan, sides: Record<Side, DrawnSide>, ctx: JudgeContext): Promise<Record<Side, JudgeResult | null>> {
    const out: Record<Side, JudgeResult | null> = { a: null, b: null };
    let waitMs = 0;
    for (const side of SIDES) {
      if (sides[side].result.status !== "done") continue;
      const recorded = plan.replay?.sides[side].judge ?? null;
      out[side] = recordedJudgeResult(recorded, ctx.redact);
      waitMs = Math.max(waitMs, recorded?.ms ?? 0);
    }
    if (out.a || out.b) await sleep(ctx.clock, Math.min(waitMs + REPLAY_SCORE_MS, JUDGE.timeoutMs), ctx.signal);
    return out;
  }
}
