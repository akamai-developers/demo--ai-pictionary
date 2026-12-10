/**
 * GET /api/arena/events: the arena as Server-Sent Events.
 *
 * One `data:` message per event, as JSON. The first is always a snapshot
 * of the whole state, so a client that connects or reconnects is correct
 * at once. A heartbeat event arrives every ARENA_TIMINGS.heartbeatMs.
 *
 * Events emitted in one burst (a model can produce dozens of shapes in one
 * chunk) are written to the socket together. A client that stops reading
 * is dropped once its backlog passes `maxBacklogBytes`, and what was queued
 * for it is freed; it reconnects and gets a fresh snapshot. With at most
 * `ARENA_RULES.maxClients` streams at once (503 past that), memory stays
 * bounded over a booth day.
 *
 * The stream joins the arena when something first reads it, not when it is
 * made. Next.js answers a HEAD request by running GET and throwing the body
 * away unread. A stream that subscribed up front would stay subscribed
 * with nobody on the other end, and 500 such requests would take every
 * place.
 */

import { ARENA_RULES } from "@config/arena";
import { CLIENT_ROLES, type ClientRole } from "@/shared/protocol";
import type { Arena, StreamClient } from "./arena";

export const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  // no-transform keeps compression from buffering the stream.
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

/** How long the browser waits before it reconnects on its own. */
export const RETRY_MS = 2_000;

export function parseRole(value: string | null | undefined): ClientRole {
  return CLIENT_ROLES.includes(value as ClientRole) ? (value as ClientRole) : "booth";
}

export interface SseOptions {
  role: ClientRole;
  /** The request's signal: aborts when the client goes away. */
  signal?: AbortSignal;
  maxBacklogBytes?: number;
  /** Who is listening, for the per-address limits. Left out in tests. */
  client?: StreamClient;
}

export function sseStream(arena: Arena, options: SseOptions): ReadableStream<Uint8Array> {
  const maxBacklog = options.maxBacklogBytes ?? ARENA_RULES.maxBacklogBytes;
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let unsubscribe: (() => void) | null = null;
  let pending = "";
  let scheduled = false;
  let joined = false;
  let closed = false;

  const release = () => {
    closed = true;
    pending = "";
    unsubscribe?.();
    unsubscribe = null;
    options.signal?.removeEventListener("abort", close);
  };

  function close() {
    if (closed) return;
    release();
    try {
      controller?.close();
    } catch {
      // Already closed or errored.
    }
  }

  /**
   * The client fell too far behind. Erroring the stream throws its queue
   * away. Closing it would not: a closed stream keeps what is queued until
   * someone reads it, and nobody is reading. The slot would be free and the
   * megabyte still held, once for every stalled connection.
   */
  function drop() {
    if (closed) return;
    release();
    try {
      // AbortError is what a cancelled response looks like, so Next.js ends it without logging an error.
      controller?.error(new DOMException("The client fell too far behind.", "AbortError"));
    } catch {
      // Already closed or errored.
    }
  }

  const flush = () => {
    scheduled = false;
    if (closed || !controller || pending === "") return;
    const chunk = encoder.encode(pending);
    pending = "";
    try {
      controller.enqueue(chunk);
    } catch {
      close();
      return;
    }
    if ((controller.desiredSize ?? 0) < -maxBacklog) drop();
  };

  const write = (text: string) => {
    if (closed) return;
    pending += text;
    if (!scheduled) {
      scheduled = true;
      setImmediate(flush);
    }
  };

  return new ReadableStream<Uint8Array>(
    {
      start(streamController) {
        controller = streamController;
        if (options.signal?.aborted) close();
        else options.signal?.addEventListener("abort", close, { once: true });
      },
      // With a high-water mark of 0, this runs only when a read is waiting: somebody is there.
      pull() {
        if (joined || closed) return;
        joined = true;
        // Another client may have taken the last place since the route looked.
        if (!arena.canSubscribe(options.client)) return close();
        write(`retry: ${RETRY_MS}\n\n`);
        unsubscribe = arena.subscribe(options.role, (_event, data) => write(`data: ${data}\n\n`), options.client);
        // The arena may have stopped, or the client gone, while it subscribed.
        if (closed) release();
      },
      cancel() {
        release();
      },
    },
    { highWaterMark: 0, size: (chunk) => chunk.byteLength },
  );
}

/** The event stream, or 503 when the arena has as many listeners as it takes. The browser retries. */
export function sseResponse(arena: Arena, options: SseOptions): Response {
  if (!arena.canSubscribe(options.client)) {
    return new Response("Too many connections. Try again shortly.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "10" },
    });
  }
  return new Response(sseStream(arena, options), { headers: SSE_HEADERS });
}
