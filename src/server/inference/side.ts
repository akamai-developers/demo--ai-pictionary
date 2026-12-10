/**
 * One side of a match, from request to finished drawing.
 *
 * `runSide` reads a stream of DrawDeltas (live from the API, or timed from
 * a replay file) and turns it into the side's events: status changes,
 * batched reasoning text, drawing ops, and telemetry. It owns the side's
 * timers, all on the injected clock:
 *
 * - first token: no token of any kind in time ends the side as
 *   "no-response", and so does a stream that ends empty. Reasoning tokens
 *   count. The arena may retry with another model.
 * - stall: after the first token, a long silence ends the side and the
 *   drawing so far is used.
 * - deadline: the draw cap. Whatever has arrived is closed and used.
 *
 * The side ends early, and the request is cancelled, as soon as the SVG
 * root closes. Models often add prose after `</svg>`.
 */

import type { Clock, TimerHandle } from "@/server/clock";
import { SvgStream, type SvgStats } from "@/server/svg/engine";
import { REDACTED_TEXT } from "@/server/svg/redact";
import { stripBadChars, stripInvisible } from "@/server/svg/values";
import { ARENA_RULES, DRAW } from "@config/arena";
import type { ArenaEvent, DrawStatus, Side, SvgOp, Telemetry } from "@/shared/protocol";
import { describeError } from "./client";
import type { DeltaStream, DrawDelta } from "./draw";

export type DrawEvent = Extract<ArenaEvent, { type: "draw.status" | "draw.reasoning" | "draw.op" | "draw.telemetry" }>;

/** Why a side stopped. */
export type SideEnd =
  /** The SVG root closed, or the engine reached a size cap. */
  | "complete"
  /** The stream ended (stop or token limit) before the root closed. The engine closed it. */
  | "finished"
  /** The draw cap. */
  | "cap"
  /** Tokens stopped arriving after the first one. */
  | "stalled"
  /** The request failed after the first token. */
  | "error"
  /**
   * No token of any kind arrived in time, the stream ended empty, or the
   * request failed before a token. The runner sends no final status for it:
   * the caller retries the side with another model or marks it "dnf".
   */
  | "no-response"
  /** The match was cancelled. */
  | "aborted";

export const SIDE_ENDS: readonly SideEnd[] = ["complete", "finished", "cap", "stalled", "error", "no-response", "aborted"];

/** One piece of model output with its time since the request started. Recordings store these. */
export interface RecordedDelta {
  t: number;
  kind: "r" | "c";
  text: string;
  /** The side's token count after this piece. */
  tokens: number;
}

export interface SideRunOptions {
  side: Side;
  /** Starts the request. Aborting the signal must cancel it. */
  open: (signal: AbortSignal) => Promise<DeltaStream>;
  /** Start of every opaque id in the drawing, unique per match and side. */
  idPrefix: string;
  /** Blind redaction for drawing text and reasoning text. Build it with `blindRedactor()`. */
  redact?: RegExp;
  clock: Clock;
  firstTokenTimeoutMs: number;
  stallTimeoutMs?: number;
  /** Clock time of the draw cap. */
  deadline: number;
  /** Cancels the side, for example when a tap interrupts an attract match. */
  signal?: AbortSignal;
  telemetryEveryMs?: number;
  reasoningEveryMs?: number;
  onEvent?: (event: DrawEvent) => void;
  /** Every piece of model output, for recordings. */
  onDelta?: (delta: RecordedDelta) => void;
}

export interface SideResult {
  /** "done" when there is a drawing to show, "dnf" otherwise. */
  status: "done" | "dnf";
  end: SideEnd;
  /** Clean SVG. Empty for a DNF. */
  svg: string;
  ops: SvgOp[];
  stats: SvgStats;
  telemetry: Telemetry;
  /** First drawing text, after any reasoning. */
  firstContentMs: number | null;
  reasoningChars: number;
  contentChars: number;
  finishReason: string | null;
  /** What went wrong, for logs. Never contains the request or the key. */
  error: string | null;
  /**
   * When the runner stopped reading the stream. Later than the telemetry's
   * elapsed time when the side waited for its final token count.
   */
  streamEndMs: number;
}

/**
 * The last characters of the reasoning text stay back for the next batch,
 * so a name is never split across two events: "Kimi " now and "K3" in the
 * next piece is one name, and redacting each batch alone would show "K3".
 * Long enough for the longest name in the catalog with its version.
 */
const HOLD_BACK_MAX = 48;
/** With no new reasoning for this long, what was held back is sent, all but the last word, so the ticker does not sit on the last words. */
const REASONING_IDLE_MS = 500;
/** How close to the end of the text a name may end and still be waiting for the rest of its version or edition. */
const NAME_TAIL_MAX = 16;

/**
 * Model output per token for SVG, measured across the catalog's tokenizers
 * (1.7 to 2.9, median 2.4). Used to estimate the token count for streams
 * that report usage only at the end and pack several tokens into a chunk.
 */
export const CHARS_PER_TOKEN = 2.4;

/** The highest speed shown or stored. */
const MAX_TOKENS_PER_SEC = 10_000;

/**
 * After the root closes, wait this long for the stream to end on its own,
 * so the server's final token count arrives. Most models stop right after
 * `</svg>`. A model that keeps writing prose is cut off here.
 */
export const COMPLETE_GRACE_MS = 400;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export async function runSide(options: SideRunOptions): Promise<SideResult> {
  const { side, clock } = options;
  const stallTimeoutMs = options.stallTimeoutMs ?? DRAW.stallTimeoutMs;
  const telemetryEveryMs = options.telemetryEveryMs ?? DRAW.telemetryEveryMs;
  const reasoningEveryMs = options.reasoningEveryMs ?? DRAW.reasoningEveryMs;
  const emit = (event: DrawEvent) => options.onEvent?.(event);

  const svg = new SvgStream({ idPrefix: options.idPrefix, redact: options.redact });
  const start = clock.now();
  const controller = new AbortController();

  let end: SideEnd | null = null;
  let error: string | null = null;
  let status: DrawStatus = "connecting";
  let firstTokenAt: number | null = null;
  let lastTokenAt: number | null = null;
  /** When the drawing closed: the root ended or a size cap was hit. */
  let completeAt: number | null = null;
  let firstContentMs: number | null = null;
  let firstStrokeMs: number | null = null;
  let chunks = 0;
  /** Pieces read from the stream, of any kind. */
  let deltas = 0;
  let reported: number | null = null;
  let reasoningChars = 0;
  let contentChars = 0;
  let finishReason: string | null = null;
  let reasoningBuffer = "";
  let reasoningShown = 0;
  let lastReasoningAt = 0;
  /** The highest token count sent so far. What is sent before the reveal never goes down. */
  let sentTokens = 0;
  let reasoningTimer: TimerHandle | null = null;
  let stallTimer: TimerHandle | null = null;
  let graceTimer: TimerHandle | null = null;
  let tickTimer: TimerHandle | null = null;
  let finalized = false;

  const stop = (reason: SideEnd) => {
    if (end !== null) return;
    end = reason;
    controller.abort();
  };

  /** The server's running count when it sends one, otherwise an estimate from the text. */
  const tokenCount = () =>
    reported ?? Math.max(chunks, Math.round((reasoningChars + contentChars) / CHARS_PER_TOKEN));

  /** `tokens`: the count to report and to work the speed out from. The real one unless told otherwise. */
  const telemetry = (tokens: number = tokenCount()): Telemetry => {
    const now = clock.now();
    // Once the drawing is complete or the side has ended, the clocks stop.
    const stopped = finalized || completeAt !== null;
    const until = stopped && lastTokenAt !== null ? lastTokenAt : now;
    const decodeMs = firstTokenAt === null ? 0 : until - firstTokenAt;
    return {
      ttftMs: firstTokenAt === null ? null : firstTokenAt - start,
      firstStrokeMs,
      elapsedMs: (completeAt ?? now) - start,
      tokens,
      // The fastest model in the catalog draws at about 500. A count the server made up must not put a million on screen.
      tokensPerSec: decodeMs >= 250 && tokens > 1 ? Math.min(MAX_TOKENS_PER_SEC, round1((tokens - 1) / (decodeMs / 1000))) : 0,
    };
  };

  const setStatus = (next: DrawStatus) => {
    if (status === next) return;
    status = next;
    emit({ type: "draw.status", side, status: next });
  };

  /**
   * Sends reasoning text that is safe to send.
   *
   * - "batch", the regular tick: all but the last HOLD_BACK_MAX characters.
   * - "idle", the model went quiet: all but the last word, which may be the
   *   first half of a name ("Deep", a pause, "Seek"). It waits for more
   *   text or the end.
   * - "all", at the end or when the drawing starts: everything.
   *
   * The cut never falls inside a name, and inside a word only when there is
   * no space to cut at.
   */
  const flushReasoning = (mode: "batch" | "idle" | "all") => {
    if (reasoningTimer !== null) {
      clock.clearTimeout(reasoningTimer);
      reasoningTimer = null;
    }
    const buffer = reasoningBuffer;
    let cut = buffer.length;
    if (mode !== "all") {
      // What a name may still continue with after a pause counts as part of the last word: "gpt-", then "oss".
      const end = mode === "idle" ? buffer.replace(/[\s\p{Pd}_.:/(,]+$/u, "").length : buffer.length;
      cut = Math.max(0, end - HOLD_BACK_MAX);
      // Not inside a word, when there is a space to cut at: "Gemma" is a name and "Gemmasaurus" is not.
      const from = mode === "idle" ? Math.max(0, end - 1) : cut;
      const space = end === 0 ? -1 : Math.max(buffer.lastIndexOf(" ", from), buffer.lastIndexOf("\n", from));
      if (space !== -1 && from - space <= HOLD_BACK_MAX) cut = space + 1;
      // And, last, not inside a name: one that starts before the cut and ends after it waits whole.
      // This runs after the step above, which could otherwise move the cut back to a space inside the name.
      // After a pause, a name that ends near the end of the text waits too: its edition may be the
      // word that was cut off ("DeepSeek V4 Pr", then "o").
      if (options.redact) {
        for (const match of buffer.matchAll(options.redact)) {
          const matchEnd = match.index + match[0].length;
          if (match.index < cut && (matchEnd > cut || (mode === "idle" && matchEnd >= end - NAME_TAIL_MAX))) cut = match.index;
        }
      }
    }
    let text = buffer.slice(0, cut);
    reasoningBuffer = buffer.slice(cut);
    // What is held back goes out on the next batch, or once the model has been quiet for a while.
    // After a quiet flush the rest waits for new text, which starts the timer again.
    if (reasoningBuffer && mode === "batch") {
      reasoningTimer = clock.setTimeout(() => flushReasoning(clock.now() - lastReasoningAt >= REASONING_IDLE_MS ? "idle" : "batch"), reasoningEveryMs);
    }
    if (!text) return;
    if (options.redact) text = text.replace(options.redact, REDACTED_TEXT);
    // A screen keeps only the tail of the reasoning. Sending more than that in one event only fills the stream.
    if (text.length > ARENA_RULES.reasoningKeepChars) text = text.slice(-ARENA_RULES.reasoningKeepChars);
    emit({ type: "draw.reasoning", side, text });
  };

  /**
   * Telemetry as sent before the reveal. The token count never goes down:
   * one model reports its real total only at the end, below the estimate
   * shown until then, and that drop would name it. The speed is worked out
   * from the count that is sent, so it does not step down either.
   */
  const shownTelemetry = (): Telemetry => {
    sentTokens = Math.max(sentTokens, tokenCount());
    return telemetry(sentTokens);
  };

  const tick = () => {
    tickTimer = null;
    if (finalized) return;
    emit({ type: "draw.telemetry", side, ...shownTelemetry() });
    tickTimer = clock.setTimeout(tick, telemetryEveryMs);
  };

  const armStall = () => {
    if (stallTimer !== null) clock.clearTimeout(stallTimer);
    stallTimer = clock.setTimeout(() => stop("stalled"), stallTimeoutMs);
  };

  const handle = (incoming: DrawDelta) => {
    // Every piece counts, text in it or not: a stream of bare token counts as fast as the socket
    // takes them is over two million pieces before the stall timer notices.
    deltas += 1;
    if (deltas > DRAW.maxDeltas) return stop(completeAt !== null ? "complete" : "finished");
    const now = clock.now();
    const t = now - start;
    // Never read past the stream's budget, however much one piece holds.
    const room = Math.max(0, DRAW.maxStreamChars - reasoningChars - contentChars);
    const reasoningText = incoming.reasoning && incoming.reasoning.length > room ? incoming.reasoning.slice(0, room) : incoming.reasoning;
    const contentRoom = room - (reasoningText?.length ?? 0);
    const contentText = incoming.content && incoming.content.length > contentRoom ? incoming.content.slice(0, contentRoom) : incoming.content;
    const overBudget = reasoningText !== incoming.reasoning || contentText !== incoming.content;
    const delta: DrawDelta = { ...incoming, reasoning: reasoningText || undefined, content: contentText || undefined };
    if (delta.finishReason) finishReason = delta.finishReason;
    const hasText = Boolean(delta.reasoning || delta.content);
    if (typeof delta.tokens === "number") {
      if (!hasText) {
        // A count with no text is the server's total for the stream so far,
        // and it replaces any estimate, even a higher one.
        reported = delta.tokens;
        if (firstTokenAt !== null) lastTokenAt = now;
      } else if (delta.tokens > (reported ?? -1)) {
        reported = delta.tokens;
      }
    }
    if (!hasText) {
      if (overBudget) stop(completeAt !== null ? "complete" : "finished");
      return;
    }

    chunks += 1;
    lastTokenAt = now;
    if (firstTokenAt === null) {
      firstTokenAt = now;
      clock.clearTimeout(firstTokenTimer);
    }
    armStall();
    reasoningChars += delta.reasoning?.length ?? 0;
    contentChars += delta.content?.length ?? 0;
    const tokens = tokenCount();

    if (delta.reasoning) {
      options.onDelta?.({ t, kind: "r", text: delta.reasoning, tokens });
      if (status !== "drawing" && completeAt === null && reasoningShown < DRAW.maxReasoningChars) {
        // Folded and stripped as it arrives, so the redactor sees "Qwen" in fullwidth letters, or split by a
        // zero-width space or a control character.
        const text = stripInvisible(stripBadChars(delta.reasoning.normalize("NFKC"))).slice(0, DRAW.maxReasoningChars - reasoningShown);
        reasoningShown += text.length;
        reasoningBuffer += text;
        lastReasoningAt = now;
        reasoningTimer ??= clock.setTimeout(() => flushReasoning("batch"), reasoningEveryMs);
      }
    }

    if (delta.content) {
      firstContentMs ??= t;
      options.onDelta?.({ t, kind: "c", text: delta.content, tokens });
      const ops = svg.push(delta.content);
      for (const op of ops) emit({ type: "draw.op", side, op });
      // "drawing" starts with the first visible shape. Gradients and other
      // definitions can take seconds and show nothing.
      if (firstStrokeMs === null && svg.stats.shapes > 0) {
        firstStrokeMs = t;
        flushReasoning("all");
        setStatus("drawing");
      }
      if (svg.done && completeAt === null) {
        // The drawing is closed. Give the stream a moment to end on its own
        // and send its final token count, then cancel it.
        completeAt = now;
        graceTimer = clock.setTimeout(() => stop("complete"), COMPLETE_GRACE_MS);
      }
    }

    // Reasoning, or text before the drawing starts (prose, a code fence).
    if (status === "connecting") setStatus("thinking");
    if (overBudget) stop(completeAt !== null ? "complete" : "finished");
  };

  /**
   * `work`, or a rejection as soon as the side is stopped: a timer can end
   * the side even when the stream is stuck waiting for its next chunk. One
   * listener per call, removed when it settles. Racing every step against
   * one promise that stays pending for the whole side left a reaction on
   * that promise each time: 340 bytes a piece, 800 MB for a flood.
   */
  const unlessStopped = <T>(work: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const onStop = () => reject(new Error("side stopped"));
      const signal = controller.signal;
      if (signal.aborted) onStop();
      else signal.addEventListener("abort", onStop, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onStop));
    });

  const onExternalAbort = () => stop("aborted");
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const firstTokenTimer = clock.setTimeout(() => {
    if (firstTokenAt === null) stop("no-response");
  }, options.firstTokenTimeoutMs);
  const capTimer = clock.setTimeout(
    () => stop(firstTokenAt === null ? "no-response" : completeAt !== null ? "complete" : "cap"),
    Math.max(0, options.deadline - start),
  );
  tickTimer = clock.setTimeout(tick, telemetryEveryMs);
  emit({ type: "draw.status", side, status: "connecting" });
  if (options.signal?.aborted) stop("aborted");

  let iterator: AsyncIterator<DrawDelta> | null = null;
  try {
    const stream = await unlessStopped(options.open(controller.signal));
    iterator = stream[Symbol.asyncIterator]();
    while (end === null) {
      const step = await unlessStopped(iterator.next());
      if (step.done) break;
      handle(step.value);
    }
    if (end === null) {
      if (firstTokenAt === null) {
        // The stream ended without a token of any kind. Nothing reached the
        // screen, so it is the same as no answer: the caller can retry.
        end = "no-response";
        error = "empty response";
      } else {
        end = completeAt !== null ? "complete" : "finished";
      }
    }
  } catch (caught) {
    if (end === null) {
      if (completeAt !== null) end = "complete";
      else {
        end = firstTokenAt === null ? "no-response" : "error";
        error = describeError(caught);
      }
    }
  } finally {
    clock.clearTimeout(firstTokenTimer);
    clock.clearTimeout(capTimer);
    if (stallTimer !== null) clock.clearTimeout(stallTimer);
    if (graceTimer !== null) clock.clearTimeout(graceTimer);
    if (tickTimer !== null) clock.clearTimeout(tickTimer);
    options.signal?.removeEventListener("abort", onExternalAbort);
    // Cancel the request in every case: a closed root, a timer, or an error.
    controller.abort();
    iterator?.return?.().catch(() => undefined);
  }

  const streamEndMs = clock.now() - start;
  for (const op of svg.finish()) emit({ type: "draw.op", side, op });
  flushReasoning("all");
  finalized = true;

  const hasDrawing = svg.hasDrawing;
  const finalTelemetry = telemetry();
  // A side with no response has shown nothing yet. The caller decides what
  // comes next: a retry with another model, or "dnf", so neither status
  // flashes on screen here.
  if (end !== "no-response") {
    setStatus(hasDrawing ? "done" : "dnf");
    // The real count is in the result, for the reveal and the store. This event comes before the reveal.
    emit({ type: "draw.telemetry", side, ...telemetry(Math.max(sentTokens, finalTelemetry.tokens)) });
  }

  return {
    status: hasDrawing ? "done" : "dnf",
    end: end ?? "finished",
    svg: hasDrawing ? svg.toSvg() : "",
    ops: [...svg.ops],
    stats: { ...svg.stats },
    telemetry: finalTelemetry,
    firstContentMs,
    reasoningChars,
    contentChars,
    finishReason,
    error,
    streamEndMs,
  };
}
