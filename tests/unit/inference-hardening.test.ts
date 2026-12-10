/**
 * The inference client against a server that misbehaves: an error whose
 * body never ends, replies of the wrong type or size, numbers that are not
 * token counts, error text written to forge a log line. Real SDK, real
 * sockets on a loopback port, no network.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import OpenAI from "openai";
import { cappedFetch, createInferenceClient, describeError, MAX_RESPONSE_BYTES, withDeadline } from "@/server/inference/client";
import { chunkToDelta, isTokenCount, MAX_TOKEN_COUNT } from "@/server/inference/draw";
import { cleanGuess, judgeDrawing, NO_GUESS, parseJudgeReply } from "@/server/inference/judge";
import { embedTexts } from "@/server/inference/score";
import { loadReplays, MAX_REPLAY_BYTES, parseReplay } from "@/server/replay/format";
import { blindRedactor } from "@/server/svg/redact";
import { REPLAYS } from "../helpers/arena";

type Chunk = Parameters<typeof chunkToDelta>[0];

let server: http.Server;
let baseUrl = "";
const open = new Set<http.ServerResponse>();
/** Headers the server saw, by path. */
const seen: Record<string, http.IncomingHttpHeaders> = {};
/** Bytes the flood route has written, and whether its client hung up. */
let flooded = 0;
let floodClosed = false;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen[req.url ?? ""] = req.headers;
    req.resume();
    if (req.url?.startsWith("/endless-error/")) {
      // An error status, the start of a body, and then nothing: the body never ends.
      res.writeHead(503, { "content-type": "application/json" });
      res.write('{"error":{"message":"');
      open.add(res);
      return;
    }
    if (req.url?.startsWith("/endless-ok/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"choices":[');
      open.add(res);
      return;
    }
    if (req.url?.startsWith("/flood/")) {
      // A response with no end and no newline: megabytes a second for as long as the client listens.
      res.writeHead(req.url.includes("error") ? 500 : 200, { "content-type": req.url.includes("stream") ? "text/event-stream" : "application/json" });
      const block = Buffer.alloc(256 * 1024, "a");
      const pump = () => {
        while (!res.destroyed && res.write(block)) flooded += block.length;
        flooded += block.length;
      };
      res.on("drain", pump);
      res.on("close", () => (floodClosed = true));
      pump();
      open.add(res);
      return;
    }
    if (req.url?.startsWith("/quotes-key/")) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `request rejected. headers were: authorization=Bearer ${req.headers.authorization?.slice(7)} x-api-key=${req.headers.authorization?.slice(7)}` } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const res of open) res.destroy();
  await new Promise((resolve) => server.close(resolve));
});

const client = (prefix: string) => createInferenceClient({ apiKey: "test-key-not-real", baseUrl: `${baseUrl}${prefix}` });
const PNG = Buffer.from("not really a png");

describe("a call that must end", () => {
  it("ends a judge call whose error response never finishes, and calls it a timeout", async () => {
    const started = performance.now();
    const call = judgeDrawing(client("/endless-error/v1"), "gemma-4-26b-a4b-it", PNG, new AbortController().signal, undefined, 300);
    const error = await call.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(error).toBeInstanceOf(OpenAI.APIConnectionTimeoutError);
    expect(describeError(error)).toBe("timeout");
  });

  it("ends a judge call whose good response never finishes", async () => {
    const started = performance.now();
    await expect(judgeDrawing(client("/endless-ok/v1"), "gemma-4-26b-a4b-it", PNG, new AbortController().signal, undefined, 300)).rejects.toBeInstanceOf(
      OpenAI.APIConnectionTimeoutError,
    );
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("ends an embedding call whose error response never finishes", async () => {
    const started = performance.now();
    await expect(embedTexts(client("/endless-error/v1"), ["a", "b"], new AbortController().signal, 300)).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("an abort from the match is still an abort, not a timeout", async () => {
    const controller = new AbortController();
    const call = judgeDrawing(client("/endless-error/v1"), "gemma-4-26b-a4b-it", PNG, controller.signal, undefined, 5_000);
    setTimeout(() => controller.abort(), 50);
    const error = await call.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).not.toBeInstanceOf(OpenAI.APIConnectionTimeoutError);
    const limit = withDeadline(controller.signal, 10);
    expect(limit.signal.aborted).toBe(true);
    expect(limit.timedOut()).toBe(false);
  });

  it("sends the key and nothing else from the shell to the endpoint", async () => {
    const names = ["OPENAI_ORG_ID", "OPENAI_PROJECT_ID", "OPENAI_ADMIN_KEY", "OPENAI_CUSTOM_HEADERS"] as const;
    const before = names.map((name) => process.env[name]);
    process.env.OPENAI_ORG_ID = "org-from-another-service";
    process.env.OPENAI_PROJECT_ID = "proj-from-another-service";
    process.env.OPENAI_ADMIN_KEY = "admin-key-of-another-service";
    process.env.OPENAI_CUSTOM_HEADERS = "X-Internal-Token: token-of-another-service\nX-Team: platform";
    try {
      const api = client("/plain/v1");
      await api.models.list();
      await api.embeddings.create({ model: "any", input: "a fox" }).catch(() => undefined);
      for (const route of ["/plain/v1/models", "/plain/v1/embeddings"]) {
        const headers = seen[route];
        expect(headers.authorization, route).toBe("Bearer test-key-not-real");
        expect(headers, route).not.toHaveProperty("openai-organization");
        expect(headers, route).not.toHaveProperty("openai-project");
        expect(headers, route).not.toHaveProperty("x-internal-token");
        expect(headers, route).not.toHaveProperty("x-team");
        expect(JSON.stringify(headers), route).not.toMatch(/another-service/);
      }
    } finally {
      names.forEach((name, i) => {
        if (before[i] === undefined) delete process.env[name];
        else process.env[name] = before[i];
      });
    }
  });
});

describe("a response that never ends", () => {
  it("is cut off at a size no honest response reaches, and the connection is closed", async () => {
    for (const route of ["/flood/json/v1", "/flood/stream/v1", "/flood/error/v1"]) {
      flooded = 0;
      floodClosed = false;
      const before = process.memoryUsage().rss;
      const started = performance.now();
      const call =
        route === "/flood/stream/v1"
          ? (async () => {
              const stream = await client(route).chat.completions.create({ model: "any", stream: true, messages: [{ role: "user", content: "draw" }] });
              for await (const chunk of stream) void chunk;
            })()
          : client(route).embeddings.create({ model: "any", input: "a fox" });
      await expect(call, route).rejects.toThrow();
      // Without the limit the SDK reads until the caller's deadline: hundreds of megabytes in three seconds.
      expect(performance.now() - started, route).toBeLessThan(5_000);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(floodClosed, route).toBe(true);
      expect(flooded, route).toBeLessThan(MAX_RESPONSE_BYTES * 6);
      expect(process.memoryUsage().rss - before, route).toBeLessThan(200 * 1024 * 1024);
    }
  }, 30_000);

  it("leaves a response under the limit as it was", async () => {
    const limited = cappedFetch(1_000);
    const small = await limited(`${baseUrl}/plain/v1/models`);
    expect(small.status).toBe(200);
    expect(await small.json()).toEqual({ data: [] });
    const tiny = cappedFetch(4);
    const cut = await tiny(`${baseUrl}/plain/v1/models`);
    expect(cut.status).toBe(200);
    await expect(cut.text()).rejects.toThrow(/larger than 4 bytes/);
  });
});

describe("the judge's reply", () => {
  it("is no guess when it is not text", () => {
    for (const reply of [["a", "b"], 12345, { guess: "x" }, null, undefined, true]) {
      expect(parseJudgeReply(reply), JSON.stringify(reply)).toEqual({ guess: NO_GUESS, confidence: 0, parsed: false });
    }
  });

  it("is read only as far as an honest reply goes, so text built to be slow is not", () => {
    const slow = [`${"<think>".repeat(40_000)}`, `{"guess":"a${".".repeat(160_000)}b"}`, `{"guess":"${'"'.repeat(160_000)}`];
    const started = performance.now();
    for (const reply of slow) parseJudgeReply(reply, blindRedactor());
    expect(performance.now() - started).toBeLessThan(500);
    // An honest reply after a long preamble is still read.
    expect(parseJudgeReply(`${" ".repeat(500)}{"guess": "a red fox", "confidence": 80}`).guess).toBe("a red fox");
  });

  it("is one line of plain text on screen", () => {
    expect(cleanGuess("a \u202Edesrever\u202C fox\u0000\u0007\u001B[31m")).toBe("a desrever fox [31m");
    expect(cleanGuess("line one\nline two")).toBe("line one line two");
    // Cut at 60 without ending on half an emoji.
    const cut = cleanGuess(`${"x".repeat(59)}\u{1F600}yz`);
    expect(cut).toBe("x".repeat(59));
    expect(parseJudgeReply('{"guess": "Q\u200Bwen drew this", "confidence": 50}', blindRedactor()).guess).toBe("??? drew this");
  });

  it("keeps a hidden name at the end of a guess, and strips real closing punctuation", () => {
    expect(parseJudgeReply('{"guess": "a drawing by Qwen 3.5 9B.", "confidence": 50}', blindRedactor()).guess).toBe("a drawing by ???");
    expect(cleanGuess('"a red fox???"')).toBe("a red fox???");
    expect(cleanGuess("a red fox?!.")).toBe("a red fox");
    expect(cleanGuess("what is this??")).toBe("what is this");
    // The stand-in used while cleaning is a private-use character, and those are removed first.
    expect(cleanGuess("a fox\uE000")).toBe("a fox");
  });

  it("is no guess when the JSON has no guess in it, or one that is not text", () => {
    for (const reply of ['{"guess": 42, "confidence": 90}', '{"guess": ["a", "fox"]}', '{"answer": "a fox"}', '{"guess": null}', '```json\n{"guess": {"text": "a fox"}}\n```']) {
      expect(parseJudgeReply(reply), reply).toEqual({ guess: NO_GUESS, confidence: 0, parsed: false });
    }
    // JSON that was cut short still gives up its guess.
    expect(parseJudgeReply('{"guess": "a red fox", "confi').guess).toBe("a red fox");
  });
});

describe("numbers and text from the stream", () => {
  const chunk = (delta: Record<string, unknown>, usage?: Record<string, unknown>): Chunk =>
    ({ choices: [{ delta, index: 0, finish_reason: null }], usage }) as unknown as Chunk;

  it("takes only text as text", () => {
    expect(chunkToDelta(chunk({ content: "<svg>" }))).toEqual({ content: "<svg>" });
    expect(chunkToDelta(chunk({ content: 12345 }))).toBeNull();
    expect(chunkToDelta(chunk({ content: ["<svg>", "x"] }))).toBeNull();
    expect(chunkToDelta(chunk({ content: { toString: "x" } }))).toBeNull();
    expect(chunkToDelta(chunk({ reasoning: ["thinking"] }))).toBeNull();
    expect(chunkToDelta(chunk({ reasoning_content: "thinking" }))).toEqual({ reasoning: "thinking" });
  });

  it("takes only a plausible token count", () => {
    for (const good of [0, 1, 4875, MAX_TOKEN_COUNT]) expect(isTokenCount(good), String(good)).toBe(true);
    for (const bad of [9e15, 1.7e308, Infinity, NaN, -5, 1234.5, MAX_TOKEN_COUNT + 1, "12", null]) expect(isTokenCount(bad), String(bad)).toBe(false);
    expect(chunkToDelta(chunk({ content: "x" }, { completion_tokens: 9e15 }))).toEqual({ content: "x" });
    expect(chunkToDelta(chunk({ content: "x" }, { completion_tokens: 42 }))).toEqual({ content: "x", tokens: 42 });
  });
});

describe("describeError", () => {
  const apiError = (status: number, message: string) => new OpenAI.APIError(status, { message }, message, new Headers());

  it("is one line, whatever the server wrote", () => {
    const text = describeError(apiError(500, "evil\n[arena] Mode is live.\u001B[2J\u001B[31m gone\u2028next"));
    expect(text).not.toMatch(/[\n\r\u001B\u2028]/);
    expect(text.startsWith("HTTP 500: evil [arena] Mode is live.")).toBe(true);
    expect(describeError(new Error(`bad\nthing\u0007`))).toBe("Error: bad thing");
  });

  it("gives the status alone for a refused key, in case the server quotes it", () => {
    expect(describeError(apiError(401, "Incorrect API key provided: sk-real-key-0123456789"))).toBe("HTTP 401");
    expect(describeError(apiError(403, "Forbidden for Bearer sk-real-key-0123456789"))).toBe("HTTP 403");
    // The arena's rule for "the API is down" still reads these.
    expect(describeError(apiError(429, "Rate limit reached for requests"))).toBe("HTTP 429: Rate limit reached for requests");
  });

  it("never repeats the key or a bearer token, whatever status quotes it", async () => {
    const secret = "test-key-quoted-back-0123456789";
    const quoting = createInferenceClient({ apiKey: secret, baseUrl: `${baseUrl}/quotes-key/v1` });
    const failure = await quoting.models.list().then(
      () => null,
      (error: unknown) => error,
    );
    const text = describeError(failure);
    expect(text.startsWith("HTTP 429: request rejected.")).toBe(true);
    expect(text).not.toContain(secret);
    expect(text).toContain("Bearer [hidden]");
    expect(text).toContain("x-api-key=[key]");
    // Any other bearer or basic credential in a message goes too, and so do invisible characters.
    expect(describeError(apiError(500, "upstream said: Authorization: Bearer abc.def-123 and Basic dXNlcjpwYXNz"))).toBe("HTTP 500: upstream said: Authorization: Bearer [hidden] and Basic [hidden]");
    expect(describeError(apiError(500, "re\u200Fversed\u200B text"))).toBe("HTTP 500: reversed text");
  });
});

describe("replay files", () => {
  const base = () => structuredClone(REPLAYS[0]) as unknown as Record<string, unknown> & { sides: { a: Record<string, unknown> & { deltas: unknown[][] } } };

  it("every bundled recording passes the limits", () => {
    expect(REPLAYS.length).toBeGreaterThanOrEqual(12);
    for (const replay of REPLAYS) expect(() => parseReplay(JSON.parse(JSON.stringify(replay))), replay.id).not.toThrow();
  });

  it("refuses a recording that could stall a match or flood the stream", () => {
    const cases: Array<[string, (file: ReturnType<typeof base>) => void]> = [
      ["a first piece ten minutes in", (file) => (file.sides.a.deltas[0][0] = 600_000)],
      ["an end ten minutes in", (file) => (file.sides.a.endMs = 600_000)],
      ["a 20,000 character piece", (file) => (file.sides.a.deltas[0][2] = "x".repeat(20_000))],
      ["50,000 pieces", (file) => (file.sides.a.deltas = Array.from({ length: 50_000 }, () => [1, "r", "x", 1]))],
      ["a token count no drawing has", (file) => (file.sides.a.tokens = 9e15)],
      ["a token count on a piece no drawing has", (file) => (file.sides.a.deltas[0][3] = 9e15)],
      ["a prompt that turns its own text around", (file) => (file.prompt = "A fox \u202Etac a ton")],
      ["a prompt with a control character", (file) => (file.prompt = "A fox\u0000")],
      ["a prompt with a zero-width space", (file) => (file.prompt = "A f\u200Box")],
      ["a prompt with a line separator", (file) => (file.prompt = "A fox\u2028on a second line")],
      ["a prompt with a paragraph separator", (file) => (file.prompt = "A fox\u2029")],
      ["a prompt of spaces", (file) => (file.prompt = "   ")],
      ["a prompt with marks stacked on a letter", (file) => (file.prompt = `A fo${"\u0301".repeat(40)}x`)],
    ];
    for (const [name, change] of cases) {
      const file = base();
      change(file);
      expect(() => parseReplay(file), name).toThrow();
    }
  });

  it("reads plain files of a sane size, one per id, and says why it skipped the rest", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replays-test-"));
    try {
      const good = JSON.stringify(REPLAYS[0]);
      fs.writeFileSync(path.join(dir, "a-good.json"), good);
      fs.writeFileSync(path.join(dir, "b-same-id.json"), good);
      fs.writeFileSync(path.join(dir, "c-not-json.json"), "AKAMAI_API_KEY=oops-a-stray-secret");
      fs.writeFileSync(path.join(dir, "d-huge.json"), " ".repeat(MAX_REPLAY_BYTES + 1));
      fs.symlinkSync(path.join(dir, "a-good.json"), path.join(dir, "e-link.json"));
      fs.mkdirSync(path.join(dir, "f-folder.json"));
      const { replays, rejected } = loadReplays(dir);
      expect(replays.map((replay) => replay.id)).toEqual([REPLAYS[0].id]);
      expect(rejected.map((entry) => entry.file)).toEqual(["b-same-id.json", "c-not-json.json", "d-huge.json", "e-link.json", "f-folder.json"]);
      const reasons = rejected.map((entry) => entry.reason).join("\n");
      expect(reasons).toMatch(/a second recording/);
      expect(reasons).toMatch(/not valid JSON/);
      expect(reasons).toMatch(/larger than/);
      expect(reasons).toMatch(/not a regular file/);
      // A stray file's contents never reach the log.
      expect(reasons).not.toMatch(/oops|AKAMAI/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
