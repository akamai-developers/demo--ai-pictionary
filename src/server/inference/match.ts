/**
 * One live match without the arena: both sides draw at once, then the judge
 * guesses each drawing and the scorer compares the guesses to the prompt.
 *
 * The record, smoke, and calibrate scripts use this. The arena (Phase 4)
 * drives the same pieces, `drawLiveSide` and `judgeSides`, phase by phase.
 */

import { ARENA_TIMINGS, JUDGE } from "@config/arena";
import type { AkamaiModel } from "@config/models";
import { systemClock, type Clock } from "@/server/clock";
import { compactDeltas, REPLAY_VERSION, type ReplayFile } from "@/server/replay/format";
import { rasterize } from "@/server/svg/raster";
import { blindRedactor } from "@/server/svg/redact";
import { judgeWinner } from "@/server/winner";
import { SIDES, type ArenaEvent, type PromptKind, type Side } from "@/shared/protocol";
import { describeError, type InferenceClient } from "./client";
import { drawSettings, openDrawStream, type DrawSettings } from "./draw";
import { judgeDrawing, NO_GUESS } from "./judge";
import { DRAW_PROMPT_VERSION } from "./prompt";
import { scoreGuesses, type GuessScore } from "./score";
import { runSide, type DrawEvent, type RecordedDelta, type SideResult } from "./side";

export interface DrawLiveSideOptions {
  client: InferenceClient;
  model: Pick<AkamaiModel, "id" | "request">;
  prompt: string;
  side: Side;
  idPrefix: string;
  clock: Clock;
  deadline: number;
  signal?: AbortSignal;
  redact?: RegExp;
  settings?: DrawSettings;
  onEvent?: (event: DrawEvent) => void;
  /**
   * Keep every piece of model output, to write a replay file. Off unless
   * asked: the booth never reads them, and they would only hold memory.
   */
  record?: boolean;
}

export interface DrawnSide {
  result: SideResult;
  /** Every piece of model output with its time. Empty unless `record` was set. */
  deltas: RecordedDelta[];
  settings: DrawSettings;
}

export async function drawLiveSide(options: DrawLiveSideOptions): Promise<DrawnSide> {
  const settings = options.settings ?? drawSettings(options.model);
  const deltas: RecordedDelta[] = [];
  const result = await runSide({
    side: options.side,
    idPrefix: options.idPrefix,
    redact: options.redact,
    clock: options.clock,
    deadline: options.deadline,
    signal: options.signal,
    firstTokenTimeoutMs: settings.firstTokenTimeoutMs,
    open: (signal) => openDrawStream(options.client, options.model, options.prompt, signal, settings),
    onEvent: options.onEvent,
    onDelta: options.record ? (delta) => deltas.push(delta) : undefined,
  });
  return { result, deltas, settings };
}

export interface JudgedSide {
  guess: string;
  confidence: number;
  /** False when the reply was not JSON or the call failed. */
  parsed: boolean;
  ms: number;
  score: GuessScore | null;
  /** Set when the judge call failed. The guess is then NO_GUESS. */
  error: string | null;
}

/**
 * Judges both drawings in parallel, then scores both guesses in one
 * embedding call. A side without a PNG (did not finish) gets null. A failed
 * judge call gives NO_GUESS with no score. Never throws.
 */
export async function judgeSides(
  client: InferenceClient,
  judgeModelId: string,
  prompt: string,
  pngs: Record<Side, Buffer | null>,
  signal: AbortSignal,
  redact?: RegExp,
): Promise<Record<Side, JudgedSide | null>> {
  const calls = await Promise.all(
    SIDES.map(async (side): Promise<JudgedSide | null> => {
      const png = pngs[side];
      if (!png) return null;
      const started = performance.now();
      try {
        const call = await judgeDrawing(client, judgeModelId, png, signal, redact);
        return { ...call, score: null, error: null };
      } catch (error) {
        return { guess: NO_GUESS, confidence: 0, parsed: false, ms: Math.round(performance.now() - started), score: null, error: describeError(error) };
      }
    }),
  );
  // A reply that was not JSON still becomes a guess and is scored; a failed call is not.
  const scorable = calls.map((call) => (call && !call.error && call.guess !== NO_GUESS ? call.guess : null));
  const scores = await scoreGuesses(client, prompt, scorable, signal);
  calls.forEach((call, index) => {
    if (call) call.score = scores[index];
  });
  return { a: calls[0], b: calls[1] };
}

export interface LiveMatchOptions {
  client: InferenceClient;
  matchId: string;
  prompt: string;
  promptKind: PromptKind;
  models: Record<Side, AkamaiModel>;
  judgeModelId: string;
  clock?: Clock;
  signal?: AbortSignal;
  /** Per-side request settings, for calibration. Defaults come from the catalog. */
  settings?: Partial<Record<Side, DrawSettings>>;
  onEvent?: (event: ArenaEvent) => void;
}

export interface LiveMatchSide {
  model: AkamaiModel;
  drawn: DrawnSide;
  /** The PNG the judge saw. Null when the side did not finish. */
  png: Buffer | null;
  judge: JudgedSide | null;
}

export interface LiveMatchResult {
  matchId: string;
  prompt: string;
  promptKind: PromptKind;
  sides: Record<Side, LiveMatchSide>;
  judgeWinner: Side;
  /** Time from the start to both sides done. */
  drawMs: number;
  /** Time spent rasterizing, judging, and scoring. */
  judgeMs: number;
}

/** Runs one match end to end against the live API. */
export async function runLiveMatch(options: LiveMatchOptions): Promise<LiveMatchResult> {
  const clock = options.clock ?? systemClock;
  const signal = options.signal ?? new AbortController().signal;
  const redact = blindRedactor();
  const emit = (event: ArenaEvent) => options.onEvent?.(event);
  const start = clock.now();
  const deadline = start + ARENA_TIMINGS.drawCapMs;

  const drawn = await Promise.all(
    SIDES.map((side) =>
      drawLiveSide({
        client: options.client,
        model: options.models[side],
        prompt: options.prompt,
        side,
        idPrefix: `${options.matchId}-${side}`,
        clock,
        deadline,
        signal,
        redact,
        settings: options.settings?.[side],
        onEvent: emit,
        // toReplayFile writes them out.
        record: true,
      }),
    ),
  );
  const drawDone = clock.now();
  // This runner does not retry. A side that never answered did not finish.
  drawn.forEach((side, index) => {
    if (side.result.end === "no-response") emit({ type: "draw.status", side: SIDES[index], status: "dnf" });
  });

  const pngs = await Promise.all(
    drawn.map((side) => (side.result.status === "done" ? rasterize(side.result.svg, { width: JUDGE.imageSize }) : null)),
  );
  const judged = await judgeSides(options.client, options.judgeModelId, options.prompt, { a: pngs[0], b: pngs[1] }, signal, redact);

  for (const side of SIDES) {
    const judge = judged[side];
    if (!judge) continue;
    emit({
      type: "judge.result",
      side,
      guess: judge.guess,
      confidence: judge.confidence,
      similarity: judge.score?.similarity ?? 0,
      match: judge.score?.match ?? false,
    });
  }

  const sides = {
    a: { model: options.models.a, drawn: drawn[0], png: pngs[0], judge: judged.a },
    b: { model: options.models.b, drawn: drawn[1], png: pngs[1], judge: judged.b },
  };
  const scoreOf = (side: LiveMatchSide) => ({
    dnf: side.drawn.result.status === "dnf",
    similarity: side.judge?.score?.similarity ?? null,
    confidence: side.judge?.confidence ?? null,
    elapsedMs: side.drawn.result.telemetry.elapsedMs,
  });

  return {
    matchId: options.matchId,
    prompt: options.prompt,
    promptKind: options.promptKind,
    sides,
    judgeWinner: judgeWinner(scoreOf(sides.a), scoreOf(sides.b)),
    drawMs: drawDone - start,
    judgeMs: clock.now() - drawDone,
  };
}

/** A finished live match as a replay file. */
export function toReplayFile(result: LiveMatchResult, id: string, recordedAt: Date = new Date()): ReplayFile {
  const side = (s: Side): ReplayFile["sides"]["a"] => {
    const { model, drawn, judge } = result.sides[s];
    const score = judge?.score;
    return {
      modelId: model.id,
      request: { maxTokens: drawn.settings.maxTokens, extraBody: drawn.settings.extraBody },
      endMs: drawn.result.streamEndMs,
      end: drawn.result.end,
      finishReason: drawn.result.finishReason,
      tokens: drawn.result.telemetry.tokens,
      judge:
        judge && score
          ? { guess: judge.guess, confidence: judge.confidence, raw: score.raw, scorer: score.scorer, ms: judge.ms }
          : null,
      deltas: compactDeltas(drawn.deltas),
    };
  };
  return {
    version: REPLAY_VERSION,
    id,
    recordedAt: recordedAt.toISOString(),
    promptVersion: DRAW_PROMPT_VERSION,
    prompt: result.prompt,
    promptKind: result.promptKind,
    sides: { a: side("a"), b: side("b") },
  };
}
