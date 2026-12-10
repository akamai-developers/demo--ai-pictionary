/**
 * The vision judge: one PNG in, one short guess out. The judge never sees
 * the prompt.
 *
 * The request asks for JSON through `response_format` (vLLM guided
 * decoding). Without it, the judge wraps its JSON in a markdown fence. The
 * parser accepts both, plus prose around the JSON, and falls back to the
 * raw text as the guess with confidence 0.
 */

import type { ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions";
import { JUDGE } from "@config/arena";
import { REDACTED_TEXT, redactText } from "@/server/svg/redact";
import { NO_GUESS } from "@/shared/protocol";
import { errorStatus, timeoutError, withDeadline, type InferenceClient } from "./client";

export const JUDGE_PROMPT =
  'You are the guesser in a drawing game. Guess what this drawing shows in 5 words or fewer. Give a confidence from 1 to 100. Reply with JSON only: {"guess": string, "confidence": number}';

export { NO_GUESS } from "@/shared/protocol";

/** Longest guess kept, in characters. The prompt asks for 5 words. */
const MAX_GUESS_CHARS = 60;

const GUESS_SCHEMA = {
  type: "object",
  properties: { guess: { type: "string" }, confidence: { type: "integer" } },
  required: ["guess", "confidence"],
  additionalProperties: false,
} as const;

export interface JudgeGuess {
  guess: string;
  /** 0 to 100. Zero when the reply could not be read. */
  confidence: number;
  /** False when the reply was not JSON and the raw text became the guess. */
  parsed: boolean;
}

const HIDDEN_MARK = "\uE000";

/**
 * A guess as it is shown, in large type on the booth:
 * one line of plain text. Control, format (bidi overrides, zero-width),
 * private-use, and broken surrogate characters become spaces. Recorded
 * guesses go through this too (src/server/arena/sources.ts).
 */
export function cleanGuess(text: string): string {
  let guess = text
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    // A hidden name is not closing punctuation: "a drawing by ???" keeps its end. The stand-in is a
    // private-use character, and the line above has just removed every one the text had.
    .replaceAll(REDACTED_TEXT, HIDDEN_MARK);
  // Quotes and closing punctuation, in any order: "a dragon". or "a dragon."
  for (let previous = ""; previous !== guess; ) {
    previous = guess;
    guess = guess.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "").replace(/[.!?,;:]+$/, "").trim();
  }
  guess = guess.replaceAll(HIDDEN_MARK, REDACTED_TEXT);
  if (guess.length > MAX_GUESS_CHARS) {
    const cut = guess.lastIndexOf(" ", MAX_GUESS_CHARS);
    // Never end on half of a character that takes two code units.
    guess = guess
      .slice(0, cut > 20 ? cut : MAX_GUESS_CHARS)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trim();
  }
  return guess;
}

function cleanConfidence(value: unknown): number {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number.parseFloat(value) : Number.NaN;
  if (!Number.isFinite(number)) return 0;
  // A fraction like 0.85 means 85.
  const scaled = number > 0 && number < 1 ? number * 100 : number;
  return Math.round(Math.min(100, Math.max(0, scaled)));
}

/**
 * Characters of a reply that are read. An honest one is under 300: the
 * request allows 64 tokens. The server enforces that limit, not this code,
 * and the patterns below take time that grows with the square of the
 * length on text built for it (4.5 s for 280 KB of unclosed `<think>`).
 */
const MAX_REPLY_CHARS = 2_000;

/** Reads the judge's reply. Never throws. */
export function parseJudgeReply(reply: unknown, redact?: RegExp): JudgeGuess {
  const finish = (guess: string, confidence: number, parsed: boolean): JudgeGuess => {
    const clean = cleanGuess(redact ? redactText(guess, redact) : guess);
    return clean ? { guess: clean, confidence, parsed } : { guess: NO_GUESS, confidence: 0, parsed: false };
  };
  // The API says `content` is a string. A server that sends an array or a number gets no guess.
  if (typeof reply !== "string") return { guess: NO_GUESS, confidence: 0, parsed: false };

  const text = reply
    .slice(0, MAX_REPLY_CHARS)
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/```[a-zA-Z]*\s*/g, "")
    .trim();

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const value: unknown = JSON.parse(text.slice(start, end + 1));
      if (value && typeof value === "object" && typeof (value as { guess?: unknown }).guess === "string") {
        const object = value as { guess: string; confidence?: unknown };
        return finish(object.guess, cleanConfidence(object.confidence), true);
      }
      // Well-formed JSON with no guess in it, or one that is a number or a list. Showing the JSON
      // itself as the guess would put braces on the booth in large type.
      return { guess: NO_GUESS, confidence: 0, parsed: false };
    } catch {
      // Fall through to the field scan.
    }
  }

  const guessField = /"guess"\s*:\s*"((?:[^"\\]|\\.)*)"/i.exec(text);
  if (guessField) {
    const confidenceField = /"confidence"\s*:\s*"?(\d+(?:\.\d+)?)/i.exec(text);
    let guess = guessField[1];
    try {
      guess = JSON.parse(`"${guess}"`) as string;
    } catch {
      // Keep the raw field text.
    }
    return finish(guess, cleanConfidence(confidenceField?.[1]), true);
  }

  const firstLine = text.split("\n").find((line) => line.trim()) ?? "";
  return finish(firstLine.replace(/^(guess|answer)\s*:\s*/i, ""), 0, false);
}

function judgeBody(modelId: string, png: Buffer, structured: boolean): ChatCompletionCreateParamsNonStreaming {
  return {
    model: modelId,
    max_tokens: JUDGE.maxTokens,
    temperature: 0,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: JUDGE_PROMPT },
          { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
        ],
      },
    ],
    ...(structured
      ? { response_format: { type: "json_schema", json_schema: { name: "guess", schema: GUESS_SCHEMA as unknown as Record<string, unknown> } } }
      : {}),
  };
}

export interface JudgeCall extends JudgeGuess {
  /** Time the call took. */
  ms: number;
}

/**
 * Asks the vision model what the drawing shows. Throws when the call fails;
 * the caller decides what to show. If the server rejects structured output
 * (HTTP 400), asks once more without it.
 */
export async function judgeDrawing(
  client: InferenceClient,
  modelId: string,
  png: Buffer,
  signal: AbortSignal,
  redact?: RegExp,
  timeoutMs: number = JUDGE.timeoutMs,
): Promise<JudgeCall> {
  const started = performance.now();
  // One deadline for the whole call, both attempts included (see withDeadline).
  const limit = withDeadline(signal, timeoutMs);
  const ask = (structured: boolean) =>
    client.chat.completions.create(judgeBody(modelId, png, structured), { signal: limit.signal, timeout: timeoutMs });
  let completion;
  try {
    try {
      completion = await ask(true);
    } catch (error) {
      if (errorStatus(error) !== 400) throw error;
      completion = await ask(false);
    }
  } catch (error) {
    // Out of time is a timeout whatever the SDK calls it, so the arena counts it as trouble with the API.
    if (limit.timedOut()) throw timeoutError();
    throw error;
  }
  const reply: unknown = completion?.choices?.[0]?.message?.content ?? "";
  return { ...parseJudgeReply(reply, redact), ms: Math.round(performance.now() - started) };
}
