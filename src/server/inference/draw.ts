/**
 * The draw call: one streaming chat completion per side.
 *
 * Chunks from the SDK become `DrawDelta`s, the one shape the side runner
 * reads. Live streams and replay files both produce them, so the runner,
 * the SVG engine, and telemetry are the same code in both modes.
 *
 * Facts about the endpoint (vLLM, checked 2026-11-24):
 * - Reasoning text arrives in `delta.reasoning`. Older vLLM builds used
 *   `delta.reasoning_content`; both are read.
 * - `stream_options.continuous_usage_stats` puts a running
 *   `usage.completion_tokens` on every chunk for most models. Some send it
 *   only at the end, and some send several tokens per chunk, so the runner
 *   counts chunks only until a real count arrives.
 */

import type { ChatCompletionChunk, ChatCompletionCreateParamsStreaming } from "openai/resources/chat/completions";
import { ARENA_TIMINGS, DRAW } from "@config/arena";
import type { AkamaiModel } from "@config/models";
import type { InferenceClient } from "./client";
import { DRAW_SYSTEM_PROMPT, drawUserMessage } from "./prompt";

export interface DrawDelta {
  /** Reasoning text. Shown in the bay as a ticker while the model thinks. */
  reasoning?: string;
  /** Drawing text: what the SVG engine reads. */
  content?: string;
  /** Running completion tokens, when the server reports them. */
  tokens?: number;
  finishReason?: string;
}

export type DeltaStream = AsyncIterable<DrawDelta>;

/** Request settings for one model: catalog overrides on top of the defaults. */
export interface DrawSettings {
  maxTokens: number;
  firstTokenTimeoutMs: number;
  extraBody: Record<string, unknown>;
}

export function drawSettings(model: Pick<AkamaiModel, "request">): DrawSettings {
  return {
    maxTokens: model.request?.maxTokens ?? DRAW.maxTokens,
    firstTokenTimeoutMs: model.request?.firstTokenTimeoutMs ?? ARENA_TIMINGS.firstTokenTimeoutMs,
    extraBody: model.request?.extraBody ?? {},
  };
}

/**
 * The request body. `extraBody` comes first so a catalog entry can add
 * fields (`chat_template_kwargs`, `reasoning_effort`, `temperature`) but can
 * never replace the model, the messages, or streaming.
 */
export function drawRequestBody(modelId: string, prompt: string, settings: DrawSettings): ChatCompletionCreateParamsStreaming {
  return {
    ...settings.extraBody,
    model: modelId,
    stream: true,
    stream_options: { include_usage: true, continuous_usage_stats: true } as ChatCompletionCreateParamsStreaming["stream_options"],
    max_tokens: settings.maxTokens,
    messages: [
      { role: "system", content: DRAW_SYSTEM_PROMPT },
      { role: "user", content: drawUserMessage(prompt) },
    ],
  };
}

interface VllmDelta {
  content?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
}

/** The most completion tokens one drawing can be said to have. The largest budget in the catalog is 5,000. */
export const MAX_TOKEN_COUNT = 100_000;

/**
 * A token count worth showing and storing. The number comes from the
 * server: 9e15 would sit in the model's leaderboard average for the rest of
 * the event.
 */
export function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TOKEN_COUNT;
}

/** One SDK chunk as a DrawDelta, or null when it carries nothing the runner uses. */
export function chunkToDelta(chunk: ChatCompletionChunk): DrawDelta | null {
  const choice = chunk.choices?.[0];
  const delta = (choice?.delta ?? {}) as VllmDelta;
  const out: DrawDelta = {};
  // The types say string. The server decides what is sent: an array or a number here would
  // reach the SVG engine, break its character count, and with it the size limit.
  const reasoning: unknown = delta.reasoning ?? delta.reasoning_content;
  const content: unknown = delta.content;
  if (typeof reasoning === "string" && reasoning) out.reasoning = reasoning;
  if (typeof content === "string" && content) out.content = content;
  const tokens: unknown = chunk.usage?.completion_tokens;
  if (isTokenCount(tokens)) out.tokens = tokens;
  if (typeof choice?.finish_reason === "string" && choice.finish_reason) out.finishReason = choice.finish_reason.slice(0, 40);
  return Object.keys(out).length > 0 ? out : null;
}

export async function* toDeltas(chunks: AsyncIterable<ChatCompletionChunk>): DeltaStream {
  for await (const chunk of chunks) {
    const delta = chunkToDelta(chunk);
    if (delta) yield delta;
  }
}

/**
 * Starts a streaming draw request. Resolves when the response starts;
 * deltas follow. Aborting `signal` cancels the request and ends the stream.
 */
export async function openDrawStream(
  client: InferenceClient,
  model: Pick<AkamaiModel, "id" | "request">,
  prompt: string,
  signal: AbortSignal,
  settings: DrawSettings = drawSettings(model),
): Promise<DeltaStream> {
  const stream = await client.chat.completions.create(drawRequestBody(model.id, prompt, settings), {
    signal,
    // Time to response headers. The side runner enforces the first-token
    // timeout and the draw cap itself.
    timeout: ARENA_TIMINGS.drawCapMs,
  });
  return toDeltas(stream);
}
