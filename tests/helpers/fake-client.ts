/**
 * A stand-in for the OpenAI SDK client, with no network. Draw requests
 * stream scripted chunks, judge requests return scripted replies, and
 * embeddings come from a small deterministic table.
 */

import OpenAI from "openai";
import type { ChatCompletionChunk } from "openai/resources/chat/completions";
import type { InferenceClient } from "@/server/inference/client";

export interface DrawScript {
  /** Content pieces, sent one per chunk. */
  content?: string[];
  reasoning?: string[];
  /** Report running usage on every chunk. */
  usage?: boolean;
  /** Throw this instead of starting the stream. */
  error?: Error;
  /** Milliseconds of real time between chunks. Keep it small. */
  delayMs?: number;
  /** Never send a chunk; wait for the abort. */
  hang?: boolean;
  /** Throw after this many chunks: a stream that dies halfway. Default error: what undici throws when the socket closes. */
  failAfter?: { chunks: number; error?: Error };
  /** No text at all: only the final chunk, with a count of zero tokens. */
  empty?: boolean;
  /** After this many chunks, go silent until the request is cancelled: a network that stops delivering. */
  stallAfter?: number;
}

export interface FakeClientOptions {
  /** Draw script per model id. */
  draw: (modelId: string) => DrawScript;
  /** Judge reply text, or an error to throw. Gets whether structured output was requested. */
  judge?: (structured: boolean) => string | Error;
  /** Embedding vector per text, or an error to throw for the whole call. */
  embed?: (text: string) => number[] | Error;
  /** Model ids for GET /models, or an error to throw. Used by the arena's live probe. */
  models?: () => string[] | Error;
}

export interface FakeClient {
  client: InferenceClient;
  /** Request bodies, in order, with the signal each call was given. */
  requests: { kind: "draw" | "judge" | "embed" | "models"; body: Record<string, unknown>; signal?: AbortSignal | null }[];
}

export function apiError(status: number, message = "error"): Error {
  return OpenAI.APIError.generate(status, { message }, message, new Headers());
}

/** What undici throws when the socket closes in the middle of a response body (checked against a real server). */
export function socketError(): Error {
  return Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
}

/** What the SDK throws when it cannot connect at all: refused, reset before headers, or no DNS. */
export function connectionError(): Error {
  return new OpenAI.APIConnectionError({ message: "Connection error." });
}

/** What the SDK throws when a call passes its `timeout`. */
export function timeoutError(): Error {
  return new OpenAI.APIConnectionTimeoutError();
}

function chunk(delta: { content?: string; reasoning?: string }, tokens: number | null, finish: string | null = null): ChatCompletionChunk {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "test",
    choices: [{ index: 0, delta: delta as ChatCompletionChunk.Choice.Delta, finish_reason: finish as ChatCompletionChunk.Choice["finish_reason"] }],
    ...(tokens === null ? {} : { usage: { prompt_tokens: 10, completion_tokens: tokens, total_tokens: tokens + 10 } }),
  };
}

const wait = (ms: number, signal?: AbortSignal | null) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

export function fakeClient(options: FakeClientOptions): FakeClient {
  const requests: FakeClient["requests"] = [];
  const create = async (body: Record<string, unknown>, requestOptions: { signal?: AbortSignal | null } = {}) => {
    const signal = requestOptions.signal;
    if (body.stream) {
      requests.push({ kind: "draw", body, signal });
      const script = options.draw(String(body.model));
      if (script.error) throw script.error;
      return (async function* () {
        let tokens = 0;
        const send = async (delta: { content?: string; reasoning?: string }) => {
          if (script.failAfter && tokens >= script.failAfter.chunks) throw script.failAfter.error ?? socketError();
          if (script.stallAfter !== undefined && tokens >= script.stallAfter) {
            await wait(600_000, signal);
            throw new OpenAI.APIUserAbortError();
          }
          tokens += 1;
          return chunk(delta, script.usage ? tokens : null);
        };
        if (script.hang) {
          await wait(60_000, signal);
          if (signal?.aborted) throw new OpenAI.APIUserAbortError();
        }
        if (script.empty) {
          yield chunk({}, 0, "stop");
          return;
        }
        for (const reasoning of script.reasoning ?? []) {
          if (signal?.aborted) throw new OpenAI.APIUserAbortError();
          if (script.delayMs) await wait(script.delayMs, signal);
          yield await send({ reasoning });
        }
        for (const content of script.content ?? []) {
          if (signal?.aborted) throw new OpenAI.APIUserAbortError();
          if (script.delayMs) await wait(script.delayMs, signal);
          yield await send({ content });
        }
        yield chunk({}, tokens, "stop");
      })();
    }
    const structured = "response_format" in body;
    requests.push({ kind: "judge", body, signal });
    const reply = options.judge?.(structured) ?? '{"guess": "a drawing", "confidence": 50}';
    if (reply instanceof Error) throw reply;
    return { choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }] };
  };
  const embeddings = async (body: { input: string[] }, requestOptions: { signal?: AbortSignal | null } = {}) => {
    requests.push({ kind: "embed", body: body as unknown as Record<string, unknown>, signal: requestOptions.signal });
    const vectors = body.input.map((text) => options.embed?.(text) ?? [1, 0, 0]);
    const failed = vectors.find((v): v is Error => v instanceof Error);
    if (failed) throw failed;
    return { data: (vectors as number[][]).map((embedding, index) => ({ embedding, index, object: "embedding" })) };
  };
  const client = {
    chat: { completions: { create } },
    embeddings: { create: embeddings },
    models: {
      list: async (requestOptions: { signal?: AbortSignal | null } = {}) => {
        requests.push({ kind: "models", body: {}, signal: requestOptions.signal });
        const ids = options.models?.() ?? ["test-model"];
        if (ids instanceof Error) throw ids;
        return { data: ids.map((id) => ({ id })) };
      },
    },
  } as unknown as InferenceClient;
  return { client, requests };
}
