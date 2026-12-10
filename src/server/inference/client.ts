/**
 * One client for the Akamai Inference API: the official `openai` SDK
 * pointed at AKAMAI_BASE_URL. Every call in this folder takes an
 * AbortSignal, and the SDK never retries on its own. The arena decides what
 * a failure means: retry a side with another model, or fall back to replay.
 */

import OpenAI from "openai";
import { getEnv } from "@/server/env";

export type InferenceClient = OpenAI;

export interface ClientOptions {
  apiKey: string;
  baseUrl: string;
}

/** The most one response may be, in bytes. A whole drawing stream with a token count on every chunk is about 1.5 MB. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * `fetch` with a limit on the response body.
 *
 * The SDK has none: it buffers a stream until it holds a whole event, and
 * reads a JSON or an error body to its end. A server that never sent a
 * newline had it holding 500 MB within three seconds, long before any
 * timer in this app fired. Past the limit the body fails with an error and
 * the connection is closed.
 */
export function cappedFetch(maxBytes: number = MAX_RESPONSE_BYTES): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    if (!response.body) return response;
    let seen = 0;
    const limited = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > maxBytes) controller.error(new Error(`The response is larger than ${maxBytes} bytes.`));
          else controller.enqueue(chunk);
        },
      }),
    );
    return new Response(limited, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

/**
 * Headers the SDK would add from OPENAI_CUSTOM_HEADERS in the shell, each
 * set to null, which tells it to leave the header out. Like the
 * organization and the project below, they were written for another
 * service and may hold a token for it.
 */
function shellHeadersOff(): Record<string, null> {
  const off: Record<string, null> = {};
  for (const line of (process.env.OPENAI_CUSTOM_HEADERS ?? "").split("\n")) {
    const colon = line.indexOf(":");
    const name = colon >= 0 ? line.slice(0, colon).trim() : "";
    if (/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) off[name] = null;
  }
  return off;
}

/** Keys given to a client in this process. `describeError` removes them from anything it returns. */
const knownKeys = new Set<string>();

export function createInferenceClient({ apiKey, baseUrl }: ClientOptions): InferenceClient {
  if (apiKey.length >= 8) knownKeys.add(apiKey);
  return new OpenAI({
    apiKey,
    baseURL: baseUrl,
    // The SDK reads OPENAI_ORG_ID, OPENAI_PROJECT_ID, OPENAI_ADMIN_KEY, and OPENAI_CUSTOM_HEADERS
    // from the shell and would send the first two and the last to this endpoint as headers. They
    // belong to another service.
    organization: null,
    project: null,
    adminAPIKey: null,
    webhookSecret: null,
    defaultHeaders: shellHeadersOff(),
    fetch: cappedFetch(),
    // Retries would hide a slow model behind a longer wait. The arena handles failures.
    maxRetries: 0,
    // Time to response headers. Each call also passes its own signal.
    timeout: 60_000,
    logLevel: "off",
  });
}

/**
 * A signal that aborts when `signal` does or after `ms`, whichever is first.
 *
 * The SDK's own `timeout` stops counting when response headers arrive. For
 * an error status it then reads the whole body with no limit, so a 503 whose
 * body never ends would hang the call, and the match waiting on it. A call
 * that must end passes this signal and, when it fails, asks `timedOut`.
 */
export function withDeadline(signal: AbortSignal, ms: number): { signal: AbortSignal; timedOut: () => boolean } {
  const deadline = AbortSignal.timeout(ms);
  return { signal: AbortSignal.any([signal, deadline]), timedOut: () => deadline.aborted && !signal.aborted };
}

/** The error a call that ran out of time fails with. `describeError` calls it "timeout". */
export function timeoutError(): Error {
  return new OpenAI.APIConnectionTimeoutError();
}

const CLIENT_KEY = Symbol.for("ai-pictionary.inference-client");

/**
 * The process-wide client, or null when there is no API key (replay mode).
 * Lives on globalThis so dev reloads and route bundles share it.
 */
export function getInferenceClient(): InferenceClient | null {
  const env = getEnv();
  if (!env.apiKey) return null;
  const holder = globalThis as { [CLIENT_KEY]?: InferenceClient };
  holder[CLIENT_KEY] ??= createInferenceClient({ apiKey: env.apiKey, baseUrl: env.baseUrl });
  return holder[CLIENT_KEY];
}

/**
 * Socket-level error codes from Node and undici. A stream that dies after its
 * headers arrived throws a raw undici error (`TypeError: terminated`, cause
 * `UND_ERR_SOCKET`), not the SDK's APIConnectionError. It means the same thing:
 * the network or the server went away.
 */
const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** True when the error, or an error it wraps, is a socket failure. */
export function isNetworkError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && NETWORK_CODES.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Text from somewhere else, made safe to log: one line, no control, escape,
 * or invisible characters, and no key. A server's error message could
 * otherwise write its own log lines or drive the operator's terminal, and
 * some servers quote the request they refused, key included.
 */
function oneLine(text: string, max = 160): string {
  let clean = text;
  for (const key of knownKeys) clean = clean.split(key).join("[key]");
  // Cf is every format character (zero-width, direction marks), Cc every control character,
  // Zl and Zp the two Unicode line breaks.
  return clean
    .replace(/\p{Cf}+/gu, "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, "$1 [hidden]")
    .trim()
    .slice(0, max);
}

/**
 * A short, safe description of a failed call: HTTP status and error type,
 * or the error name. Never the request, its headers, or the key. An
 * authentication failure gives the status alone: some servers quote the key
 * they refused.
 */
export function describeError(error: unknown): string {
  if (error instanceof OpenAI.APIUserAbortError) return "aborted";
  if (error instanceof OpenAI.APIConnectionTimeoutError) return "timeout";
  if (error instanceof OpenAI.APIConnectionError || isNetworkError(error)) return "connection error";
  if (error instanceof OpenAI.APIError) {
    const status = error.status ?? "no status";
    if (status === 401 || status === 403) return `HTTP ${status}`;
    // The SDK starts its message with the status ("429 Rate limit..."): say it once.
    const message = typeof error.message === "string" ? oneLine(error.message.replace(/^\d{3}\s+/, "")) : "";
    return `HTTP ${status}${message ? `: ${message}` : ""}`;
  }
  if (error instanceof Error) return `${oneLine(error.name, 60)}: ${oneLine(error.message)}`;
  return "unknown error";
}

/** HTTP status of a failed call, when there was a response. */
export function errorStatus(error: unknown): number | null {
  return error instanceof OpenAI.APIError && typeof error.status === "number" ? error.status : null;
}

/** Lists model ids. Used to check that the endpoint answers. */
export async function listModelIds(client: InferenceClient, signal?: AbortSignal): Promise<string[]> {
  const page = await client.models.list({ signal, timeout: 10_000 });
  return page.data.map((model) => model.id);
}
