import { describe, expect, it } from "vitest";
import { getModel, type AkamaiModel } from "@config/models";
import { NO_GUESS } from "@/server/inference/judge";
import { runLiveMatch, toReplayFile } from "@/server/inference/match";
import { parseReplay } from "@/server/replay/format";
import type { ArenaEvent } from "@/shared/protocol";
import { apiError, fakeClient, type DrawScript, type FakeClientOptions } from "../helpers/fake-client";

const DRAWING = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">',
  '<rect width="400" height="400" fill="#9cf"/>',
  '<ellipse cx="200" cy="220" rx="120" ry="80" fill="#e66" stroke="#222" stroke-width="4"/>',
  '<circle cx="170" cy="200" r="10" fill="#222"/>',
  "</svg>",
];

const A = getModel("glm-5.3-flash")!;
const B = getModel("gpt-oss-120b")!;

async function play(options: Partial<FakeClientOptions> & { draw?: (id: string) => DrawScript }, models: { a: AkamaiModel; b: AkamaiModel } = { a: A, b: B }) {
  const fake = fakeClient({
    draw: options.draw ?? (() => ({ content: DRAWING, usage: true })),
    judge: options.judge ?? (() => '{"guess": "red fish", "confidence": 80}'),
    embed: options.embed ?? ((text) => (text.includes("fish") ? [0.9, 0.1] : [1, 0])),
  });
  const events: ArenaEvent[] = [];
  const result = await runLiveMatch({
    client: fake.client,
    matchId: "m1",
    prompt: "A fish in a pond",
    promptKind: "card",
    models,
    judgeModelId: "gemma-4-26b-a4b-it",
    onEvent: (event) => events.push(event),
  });
  return { fake, events, result };
}

describe("runLiveMatch", () => {
  it("draws both sides, judges both drawings, and scores both guesses", async () => {
    const { fake, events, result } = await play({});
    for (const side of ["a", "b"] as const) {
      expect(result.sides[side].drawn.result.status).toBe("done");
      expect(result.sides[side].png).not.toBeNull();
      expect(result.sides[side].judge).toMatchObject({ guess: "red fish", confidence: 80, error: null });
      expect(result.sides[side].judge?.score?.scorer).toBe("embedding");
    }
    expect(fake.requests.map((r) => r.kind).sort()).toEqual(["draw", "draw", "embed", "judge", "judge"]);
    const judged = events.filter((e) => e.type === "judge.result");
    expect(judged.map((e) => e.type === "judge.result" && e.side)).toEqual(["a", "b"]);
    // Judge results come after every drawing event.
    const lastDraw = events.findLastIndex((e) => e.type.startsWith("draw."));
    expect(events.findIndex((e) => e.type === "judge.result")).toBeGreaterThan(lastDraw);
  });

  it("namespaces each side's ids by match and side", async () => {
    const { result } = await play({ draw: () => ({ content: ['<svg viewBox="0 0 400 400"><defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient></defs>', '<rect width="400" height="400" fill="url(#g)"/></svg>'] }) });
    expect(result.sides.a.drawn.result.svg).toMatch(/id="m1-a-/);
    expect(result.sides.b.drawn.result.svg).toMatch(/id="m1-b-/);
  });

  it("does not judge a side that did not finish, and the other side wins", async () => {
    const { fake, result } = await play({ draw: (id) => (id === A.id ? { content: ["I would rather not draw that."] } : { content: DRAWING }) });
    expect(result.sides.a.drawn.result.status).toBe("dnf");
    expect(result.sides.a.judge).toBeNull();
    expect(result.judgeWinner).toBe("b");
    expect(fake.requests.filter((r) => r.kind === "judge")).toHaveLength(1);
  });

  it("gives up on a model that sends nothing before its first-token timeout", async () => {
    const quiet: AkamaiModel = { ...A, request: { ...A.request, firstTokenTimeoutMs: 60 } };
    const { result } = await play({ draw: (id) => (id === A.id ? { hang: true } : { content: DRAWING }) }, { a: quiet, b: B });
    expect(result.sides.a.drawn.result.end).toBe("no-response");
    expect(result.sides.a.drawn.result.status).toBe("dnf");
    expect(result.sides.b.drawn.result.status).toBe("done");
  });

  it("reports a rate-limited draw request as no-response with the status", async () => {
    const { result } = await play({ draw: (id) => (id === A.id ? { error: apiError(429, "Rate limit reached for requests") } : { content: DRAWING }) });
    expect(result.sides.a.drawn.result.end).toBe("no-response");
    expect(result.sides.a.drawn.result.error).toMatch(/HTTP 429/);
  });

  it("shows NO_GUESS with no score when the judge call fails", async () => {
    const { result, events } = await play({ judge: () => apiError(500, "boom") });
    expect(result.sides.a.judge).toMatchObject({ guess: NO_GUESS, confidence: 0, score: null });
    expect(result.sides.a.judge?.error).toMatch(/HTTP 500/);
    expect(events.find((e) => e.type === "judge.result")).toMatchObject({ guess: NO_GUESS, similarity: 0, match: false });
  });

  it("scores with word overlap when embeddings fail", async () => {
    const { result } = await play({ embed: () => apiError(503, "down") });
    expect(result.sides.a.judge?.score?.scorer).toBe("overlap");
    expect(result.sides.a.judge?.score?.match).toBe(true);
  });

  it("turns into a valid replay file with no request headers or keys", async () => {
    const { result } = await play({ draw: () => ({ reasoning: ["Plan: a fish."], content: DRAWING, usage: true }) });
    const replay = parseReplay(JSON.parse(JSON.stringify(toReplayFile(result, "fish-pond"))));
    expect(replay.sides.a.modelId).toBe(A.id);
    expect(replay.sides.a.deltas.length).toBeGreaterThan(0);
    expect(replay.sides.a.judge).toMatchObject({ guess: "red fish", scorer: "embedding" });
    expect(replay.sides.a.request).toEqual({ maxTokens: 4096, extraBody: { chat_template_kwargs: { enable_thinking: false } } });
    expect(JSON.stringify(replay)).not.toMatch(/authorization|bearer|api[_-]?key/i);
  });
});
