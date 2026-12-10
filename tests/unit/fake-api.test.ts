/**
 * The real OpenAI SDK against the fake inference API (tests/fake-api) over
 * real sockets on localhost. Checks how each failure surfaces to the side
 * runner and the judge: what `end` and `error` a dropped socket, a rate
 * limit, a hang, or an empty stream produce. The arena's rules key off
 * these (tests/unit/arena-failures.test.ts). No outside network.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getModel } from "@config/models";
import { systemClock } from "@/server/clock";
import { createInferenceClient, describeError, listModelIds, type InferenceClient } from "@/server/inference/client";
import { NO_GUESS } from "@/server/inference/judge";
import { drawLiveSide, judgeSides } from "@/server/inference/match";
import { scoreGuesses } from "@/server/inference/score";
import { isApiDown } from "@/server/arena/sources";
import { startFakeApi, wordVector, type FakeApi, type Faults } from "../fake-api/fake-api";
import { assertCleanSvg } from "../helpers/svg";

let api: FakeApi;
let client: InferenceClient;
const model = getModel("gpt-oss-120b")!;

beforeAll(async () => {
  api = await startFakeApi();
  client = createInferenceClient({ apiKey: "test-key", baseUrl: api.baseUrl });
});

afterAll(async () => {
  await api.close();
});

/** Each test starts with no faults and no pause between chunks. */
function faults(next: Partial<Faults> = {}) {
  api.setFaults({ paceMs: 0, ...next });
}

beforeEach(() => faults());

function draw(firstTokenTimeoutMs = 2_000) {
  return drawLiveSide({
    client,
    model,
    prompt: "A pelican riding a bicycle",
    side: "a",
    idPrefix: "mtest-a",
    clock: systemClock,
    deadline: systemClock.now() + 20_000,
    settings: { maxTokens: 4096, firstTokenTimeoutMs, extraBody: {} },
  });
}

describe("drawing through the real SDK", () => {
  it("a healthy stream gives a clean drawing with a token count from the server", async () => {
    const { result } = await draw();
    expect(result).toMatchObject({ status: "done", error: null });
    expect(["complete", "finished"]).toContain(result.end);
    expect(result.telemetry.tokens).toBeGreaterThan(20);
    assertCleanSvg(result.svg);
    expect(api.state().counts.draw).toBe(1);
  });

  it("a socket that closes mid-stream is a connection error, and the drawing so far is kept", async () => {
    faults({ draw: "midstream" });
    const { result } = await draw();
    expect(result.end).toBe("error");
    expect(result.error).toBe("connection error");
    expect(isApiDown(result.error)).toBe(true);
    if (result.status === "done") assertCleanSvg(result.svg);
  });

  it("a socket that closes before any response is no response, as a connection error", async () => {
    faults({ draw: "reset" });
    const { result } = await draw();
    expect(result).toMatchObject({ end: "no-response", status: "dnf", error: "connection error" });
  });

  it("nothing listening is a connection error too", async () => {
    const nowhere = createInferenceClient({ apiKey: "test-key", baseUrl: "http://127.0.0.1:1/v1" });
    await expect(listModelIds(nowhere)).rejects.toSatisfy((error) => describeError(error) === "connection error");
  });

  it.each([
    ["429", /^HTTP 429: Rate limit/, true],
    ["500", /^HTTP 500/, false],
  ] as const)("HTTP %s before the stream is no response, and says so", async (status, message, down) => {
    faults({ draw: status });
    const { result } = await draw();
    expect(result.end).toBe("no-response");
    expect(result.error).toMatch(message);
    expect(isApiDown(result.error)).toBe(down);
  });

  it("a request that is never answered ends at the first-token timeout, as no response", async () => {
    faults({ draw: "hang" });
    const started = Date.now();
    const { result } = await draw(400);
    expect(result).toMatchObject({ end: "no-response", error: null });
    expect(Date.now() - started).toBeGreaterThanOrEqual(390);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("a first token later than the timeout is no response; one inside it draws", async () => {
    faults({ draw: "slow", slowMs: 1_200 });
    expect((await draw(400)).result.end).toBe("no-response");
    faults({ draw: "slow", slowMs: 150 });
    expect((await draw(1_500)).result.status).toBe("done");
  });

  it("an empty stream is no response, so the arena can retry it", async () => {
    faults({ draw: "empty" });
    const { result } = await draw();
    expect(result).toMatchObject({ end: "no-response", status: "dnf", error: "empty response", contentChars: 0 });
  });

  it("garbage is a finished side with no drawing", async () => {
    faults({ draw: "garbage" });
    const { result } = await draw();
    expect(result).toMatchObject({ end: "finished", status: "dnf", svg: "" });
    expect(result.ops).toEqual([]);
  });

  it("thinking until the budget runs out is a finished side with no drawing", async () => {
    faults({ draw: "think" });
    const { result } = await draw();
    expect(result).toMatchObject({ end: "finished", status: "dnf", finishReason: "length" });
    expect(result.reasoningChars).toBeGreaterThan(100);
  });

  it("drawTimes limits a fault to the first requests", async () => {
    faults({ draw: "reset", drawTimes: 1 });
    expect((await draw()).result.end).toBe("no-response");
    expect((await draw()).result.status).toBe("done");
  });
});

describe("judge, scorer, and models through the real SDK", () => {
  const png = Buffer.from("not really a png");
  const signal = () => AbortSignal.timeout(10_000);

  it("a healthy judge guesses and the guesses are scored with embeddings", async () => {
    const judged = await judgeSides(client, "gemma-4-26b-a4b-it", "A pelican riding a bicycle", { a: png, b: png }, signal());
    expect(judged.a).toMatchObject({ guess: "pelican", parsed: true, error: null });
    expect(judged.a?.score).toMatchObject({ scorer: "embedding", match: true });
    expect(judged.b?.score).toMatchObject({ scorer: "embedding", match: false });
  });

  it("a judge that fails gives No guess with the reason for the log", async () => {
    faults({ judge: "500" });
    const judged = await judgeSides(client, "gemma-4-26b-a4b-it", "A pelican riding a bicycle", { a: png, b: null }, signal());
    expect(judged.a).toMatchObject({ guess: NO_GUESS, confidence: 0, score: null });
    expect(judged.a?.error).toMatch(/^HTTP 500/);
    expect(judged.b).toBeNull();
  });

  it("a judge that answers in prose: the prose is the guess", async () => {
    faults({ judge: "garbage" });
    const judged = await judgeSides(client, "gemma-4-26b-a4b-it", "A pelican riding a bicycle", { a: png, b: null }, signal());
    expect(judged.a).toMatchObject({ guess: "Hmm, that looks like it could be many things", confidence: 0, parsed: false });
  });

  it.each(["500", "reset", "garbage"] as const)("embeddings that fail (%s) fall back to word overlap", async (fault) => {
    faults({ embed: fault });
    const [score] = await scoreGuesses(client, "A pelican riding a bicycle", ["pelican on a bike"], signal());
    expect(score).toMatchObject({ scorer: "overlap", match: true, similarity: 0.733 });
  });

  it.each(["reset", "500", "garbage"] as const)("GET /models that fails (%s) throws, for the probe", async (fault) => {
    faults({ models: fault });
    await expect(listModelIds(client, signal())).rejects.toBeDefined();
    faults();
    expect((await listModelIds(client, signal())).length).toBeGreaterThan(11);
  });

  it("refuses a request without a key, like the real endpoint", async () => {
    const res = await fetch(`${api.baseUrl}/models`);
    expect(res.status).toBe(401);
  });

  it("word vectors score shared words high and unrelated text at zero", () => {
    const dot = (x: number[], y: number[]) => x.reduce((sum, value, i) => sum + value * y[i], 0);
    expect(dot(wordVector("a pelican"), wordVector("the pelican"))).toBeCloseTo(1);
    expect(dot(wordVector("a pelican"), wordVector("a red balloon"))).toBe(0);
  });
});
