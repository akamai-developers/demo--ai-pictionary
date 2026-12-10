/**
 * A fake Akamai Inference API on localhost that can be told to fail.
 *
 * The browser tests point the app at it (AKAMAI_BASE_URL), so they run
 * live matches with no real key and no network, and can inject what a
 * booth sees on a bad day: the API down, rate limits, a stream that dies
 * halfway, a model that never answers or answers late, empty or garbage
 * output, a judge or embedding call that fails. Vitest starts it in process
 * to check the real SDK against real sockets (tests/unit/fake-api.test.ts).
 *
 * OpenAI-compatible, like the real endpoint (vLLM):
 *   GET  /v1/models             the catalog ids
 *   POST /v1/chat/completions   stream: true is a drawing: SSE chunks of a
 *                               real model's SVG (tests/fixtures/svg) with a
 *                               running token count. Otherwise the judge: a
 *                               JSON guess.
 *   POST /v1/embeddings         word-hash vectors, so shared words score high
 *
 * Control, outside /v1:
 *   POST /__faults   {"draw": "midstream", "drawTimes": 1, "judge": "500", "paceMs": 10}
 *                    sets what fails from now on and clears the counts. {} is all ok.
 *   GET  /__faults   the faults, request counts by kind, and the last requests
 *   GET  /__health   200
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AKAMAI_MODELS } from "@config/models";
import { contentWords, promptSubject } from "@/server/inference/score";

export const DRAW_FAULTS = ["ok", "reset", "hang", "429", "500", "midstream", "slow", "empty", "garbage", "think"] as const;
export const CALL_FAULTS = ["ok", "reset", "hang", "429", "500", "garbage"] as const;

/**
 * - reset: the socket closes before any response (connection error).
 * - hang: the request is accepted and never answered.
 * - 429, 500: that status with an OpenAI-style error body.
 * - midstream: the drawing starts, then the socket closes about 40% in.
 * - slow: headers at once, then `slowMs` before the first token, then a normal drawing.
 * - empty: a stream with no text at all.
 * - garbage: prose and markup that is not a drawing.
 * - think: reasoning only, until the token budget runs out (finish_reason "length").
 */
export type DrawFault = (typeof DRAW_FAULTS)[number];
export type CallFault = (typeof CALL_FAULTS)[number];
export type RequestKind = "draw" | "judge" | "embed" | "models";

export interface Faults {
  draw: DrawFault;
  /** Apply the draw fault to this many draw requests, then draw normally. Null: every one. */
  drawTimes: number | null;
  judge: CallFault;
  embed: CallFault;
  models: CallFault;
  /** Milliseconds between drawing chunks. */
  paceMs: number;
  /** Wait before the first token for the "slow" fault. */
  slowMs: number;
}

export const NO_FAULTS: Faults = { draw: "ok", drawTimes: null, judge: "ok", embed: "ok", models: "ok", paceMs: 15, slowMs: 12_000 };

export interface LoggedRequest {
  kind: RequestKind;
  model: string | null;
  /** The fault applied to this request. */
  fault: string;
  at: number;
}

export interface FakeApiState {
  faults: Faults;
  counts: Record<RequestKind, number>;
  log: LoggedRequest[];
}

export interface FakeApi {
  url: string;
  /** The OpenAI base URL to give the app: `${url}/v1`. */
  baseUrl: string;
  port: number;
  setFaults(faults: Partial<Faults>): void;
  state(): FakeApiState;
  close(): Promise<void>;
}

const SVG_DIR = path.resolve(process.cwd(), "tests/fixtures/svg");

/** Real model output, prose and fences included, so the app's engine does real work. */
function loadDrawings(): string[] {
  const files = fs.existsSync(SVG_DIR) ? fs.readdirSync(SVG_DIR).filter((file) => file.endsWith(".txt")).sort() : [];
  const drawings = files.map((file) => fs.readFileSync(path.join(SVG_DIR, file), "utf8"));
  return drawings.length > 0
    ? drawings
    : ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"><rect width="400" height="400" fill="#9cf"/><circle cx="200" cy="200" r="120" fill="#e66" stroke="#222" stroke-width="6"/></svg>'];
}

const GARBAGE =
  "Sure! Here is my drawing of the scene.\n```svg\n<svg><bogus>\u0007 �</bogus><script>alert(1)</script><foreignObject><p>hi</p></foreignObject></svg>\n```\nI hope you like it! Let me know if you want changes.";

const THINKING = "Let me plan the canvas first. The subject goes in the middle, large, with bold outlines. ".repeat(4);

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Pieces of 6 to 20 characters, the same every time for the same text. */
function pieces(text: string, seed: number): string[] {
  const out: string[] = [];
  let state = seed || 1;
  for (let i = 0; i < text.length; ) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const size = 6 + (state % 15);
    out.push(text.slice(i, i + size));
    i += size;
  }
  return out;
}

/** A unit vector over hashed content words: texts that share words point the same way. */
export function wordVector(text: string, dims = 64): number[] {
  const vector = new Array<number>(dims).fill(0);
  for (const word of contentWords(text)) vector[hash(word) % dims] += 1;
  const norm = Math.hypot(...vector);
  return norm === 0 ? vector : vector.map((value) => value / norm);
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
      if (body.length > 2_000_000) req.destroy();
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function sendError(res: http.ServerResponse, status: 429 | 500 | 401 | 404 | 400): void {
  const message = {
    429: "Rate limit reached for requests",
    500: "Internal server error",
    401: "Missing or invalid API key",
    404: "Not found",
    400: "Bad request",
  }[status];
  sendJson(res, status, { error: { message, type: status === 429 ? "rate_limit_error" : "server_error", code: status } });
}

export async function startFakeApi(options: { port?: number; host?: string } = {}): Promise<FakeApi> {
  const host = options.host ?? "127.0.0.1";
  const drawings = loadDrawings();
  let faults: Faults = { ...NO_FAULTS };
  let counts: Record<RequestKind, number> = { draw: 0, judge: 0, embed: 0, models: 0 };
  let log: LoggedRequest[] = [];
  let faultedDraws = 0;
  let judgeCalls = 0;
  /** The last prompt drawn, so the judge can guess something about it. The real judge never sees it. */
  let lastPrompt = "a drawing";
  const open = new Set<http.ServerResponse>();
  const closing = new AbortController();

  const record = (kind: RequestKind, model: string | null, fault: string) => {
    counts[kind] += 1;
    log.push({ kind, model, fault, at: Date.now() });
    if (log.length > 200) log = log.slice(-200);
  };

  /** Faults shared by every kind: no answer, a dropped socket, an error status. True when handled. */
  const common = (fault: string, req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    if (fault === "reset") {
      req.socket.destroy();
      return true;
    }
    if (fault === "hang") {
      // Never answer. The client gives up; closing the server ends it.
      open.add(res);
      res.on("close", () => open.delete(res));
      return true;
    }
    if (fault === "429" || fault === "500") {
      sendError(res, Number(fault) as 429 | 500);
      return true;
    }
    return false;
  };

  const chunk = (model: string, delta: Record<string, unknown>, tokens: number | null, finish: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(tokens === null ? {} : { usage: { prompt_tokens: 420, completion_tokens: tokens, total_tokens: 420 + tokens } }),
    })}\n\n`;

  async function draw(req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>): Promise<void> {
    const model = String(body.model ?? "unknown");
    const messages = Array.isArray(body.messages) ? (body.messages as { role?: string; content?: unknown }[]) : [];
    const user = messages.find((message) => message.role === "user");
    const prompt = typeof user?.content === "string" ? user.content.replace(/^Draw this scene:\s*/i, "").trim() : "";
    if (prompt) lastPrompt = prompt;

    const faulted = faults.draw !== "ok" && (faults.drawTimes === null || faultedDraws < faults.drawTimes);
    if (faulted) faultedDraws += 1;
    const fault: DrawFault = faulted ? faults.draw : "ok";
    record("draw", model, fault);
    if (common(fault, req, res)) return;

    const signal = AbortSignal.any([closing.signal, abortOnClose(res)]);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    open.add(res);
    res.on("close", () => open.delete(res));
    let tokens = 0;
    const write = (delta: Record<string, unknown>, finish: string | null = null) => {
      if (res.writableEnded || res.destroyed) return;
      if (delta.content || delta.reasoning) tokens += 1;
      res.write(chunk(model, delta, tokens, finish));
    };
    const end = (finish: string) => {
      write({}, finish);
      if (!res.writableEnded && !res.destroyed) res.end("data: [DONE]\n\n");
    };

    write({ role: "assistant", content: "" });
    if (fault === "empty") {
      res.write(chunk(model, {}, 0, "stop"));
      res.end("data: [DONE]\n\n");
      return;
    }
    if (fault === "slow") await sleep(faults.slowMs, signal);

    if (fault === "think") {
      for (const piece of pieces(THINKING, hash(model))) {
        if (signal.aborted) return;
        write({ reasoning: piece });
        await sleep(faults.paceMs * 2, signal);
      }
      return end("length");
    }

    const text = fault === "garbage" ? GARBAGE : drawings[hash(`${model}|${prompt}`) % drawings.length];
    const parts = pieces(text, hash(model));
    const cut = fault === "midstream" ? Math.max(2, Math.floor(parts.length * 0.4)) : parts.length;
    for (let i = 0; i < cut; i++) {
      if (signal.aborted) return;
      write({ content: parts[i] });
      await sleep(faults.paceMs, signal);
    }
    if (fault === "midstream") {
      req.socket.destroy();
      return;
    }
    end("stop");
  }

  function judge(req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>): void {
    const model = String(body.model ?? "unknown");
    record("judge", model, faults.judge);
    if (common(faults.judge, req, res)) return;
    judgeCalls += 1;
    const subject = promptSubject(lastPrompt).toLowerCase();
    // Every other guess names the subject, so both MATCH and MISS show up.
    const reply =
      faults.judge === "garbage"
        ? "Hmm, that looks like it could be many things."
        : JSON.stringify({ guess: judgeCalls % 2 === 1 ? subject : "a red balloon", confidence: judgeCalls % 2 === 1 ? 74 : 41 });
    sendJson(res, 200, {
      id: "chatcmpl-fake-judge",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
      usage: { prompt_tokens: 300, completion_tokens: 12, total_tokens: 312 },
    });
  }

  function embed(req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>): void {
    record("embed", String(body.model ?? "unknown"), faults.embed);
    if (common(faults.embed, req, res)) return;
    const input = Array.isArray(body.input) ? body.input.map(String) : [String(body.input ?? "")];
    // Garbage: one vector short, which the app must notice.
    const texts = faults.embed === "garbage" ? input.slice(1) : input;
    sendJson(res, 200, {
      object: "list",
      model: body.model,
      data: texts.map((text, index) => ({ object: "embedding", index, embedding: wordVector(text) })),
      usage: { prompt_tokens: input.length * 4, total_tokens: input.length * 4 },
    });
  }

  function models(req: http.IncomingMessage, res: http.ServerResponse): void {
    record("models", null, faults.models);
    if (common(faults.models, req, res)) return;
    if (faults.models === "garbage") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{not json");
      return;
    }
    sendJson(res, 200, { object: "list", data: AKAMAI_MODELS.map((m) => ({ id: m.id, object: "model", created: 0, owned_by: "fake" })) });
  }

  const setFaults = (next: Partial<Faults>) => {
    const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
      allowed.includes(value as T) ? (value as T) : fallback;
    faults = {
      draw: pick(next.draw, DRAW_FAULTS, "ok"),
      drawTimes: typeof next.drawTimes === "number" && next.drawTimes >= 0 ? Math.floor(next.drawTimes) : null,
      judge: pick(next.judge, CALL_FAULTS, "ok"),
      embed: pick(next.embed, CALL_FAULTS, "ok"),
      models: pick(next.models, CALL_FAULTS, "ok"),
      paceMs: typeof next.paceMs === "number" && next.paceMs >= 0 ? next.paceMs : NO_FAULTS.paceMs,
      slowMs: typeof next.slowMs === "number" && next.slowMs >= 0 ? next.slowMs : NO_FAULTS.slowMs,
    };
    counts = { draw: 0, judge: 0, embed: 0, models: 0 };
    log = [];
    faultedDraws = 0;
    judgeCalls = 0;
  };

  const state = (): FakeApiState => ({ faults, counts: { ...counts }, log: [...log] });

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/__health") return sendJson(res, 200, { ok: true });
      if (url.pathname === "/__faults") {
        if (req.method === "POST") {
          let next: Partial<Faults> = {};
          try {
            next = JSON.parse((await readBody(req)) || "{}") as Partial<Faults>;
          } catch {
            return sendError(res, 400);
          }
          setFaults(next);
        }
        return sendJson(res, 200, state());
      }
      if (!url.pathname.startsWith("/v1/")) return sendError(res, 404);
      if (!/^Bearer\s+\S+/i.test(req.headers.authorization ?? "")) return sendError(res, 401);
      if (req.method === "GET" && url.pathname === "/v1/models") return models(req, res);
      if (req.method !== "POST") return sendError(res, 404);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      } catch {
        return sendError(res, 400);
      }
      if (url.pathname === "/v1/chat/completions") return body.stream ? draw(req, res, body) : judge(req, res, body);
      if (url.pathname === "/v1/embeddings") return embed(req, res, body);
      return sendError(res, 404);
    })().catch(() => {
      if (!res.headersSent) sendError(res, 500);
      else res.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : (options.port ?? 0);
  const url = `http://${host}:${port}`;

  return {
    url,
    baseUrl: `${url}/v1`,
    port,
    setFaults,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        closing.abort();
        for (const res of open) res.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A signal that aborts when the client goes away. */
function abortOnClose(res: http.ServerResponse): AbortSignal {
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  return controller.signal;
}
