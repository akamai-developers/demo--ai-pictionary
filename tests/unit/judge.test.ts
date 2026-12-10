import { describe, expect, it } from "vitest";
import { judgeDrawing, JUDGE_PROMPT, NO_GUESS, parseJudgeReply } from "@/server/inference/judge";
import { blindRedactor } from "@/server/svg/redact";
import { apiError, fakeClient } from "../helpers/fake-client";

const PNG = Buffer.from("89504e470d0a1a0a", "hex");

describe("parseJudgeReply", () => {
  it("reads plain JSON", () => {
    expect(parseJudgeReply('{"guess": "bird riding a bicycle", "confidence": 95}')).toEqual({
      guess: "bird riding a bicycle",
      confidence: 95,
      parsed: true,
    });
  });

  it("reads JSON inside a markdown fence, as the judge sends it without structured output", () => {
    expect(parseJudgeReply('```json\n{"guess": "octopus playing drums", "confidence": 100}\n```')).toEqual({
      guess: "octopus playing drums",
      confidence: 100,
      parsed: true,
    });
  });

  it("reads JSON with prose around it", () => {
    const reply = 'Sure! Here is my answer:\n{"guess": "a lighthouse", "confidence": 70}\nHope that helps.';
    expect(parseJudgeReply(reply)).toMatchObject({ guess: "a lighthouse", confidence: 70, parsed: true });
  });

  it("reads the fields from broken JSON", () => {
    expect(parseJudgeReply('{"guess": "a \\"red\\" fox", "confidence": 80')).toMatchObject({ guess: 'a "red" fox', confidence: 80, parsed: true });
  });

  it("uses the raw text as the guess with confidence 0 when there is no JSON", () => {
    expect(parseJudgeReply("A cat at a laptop.")).toEqual({ guess: "A cat at a laptop", confidence: 0, parsed: false });
    expect(parseJudgeReply("Guess: penguin surfing")).toEqual({ guess: "penguin surfing", confidence: 0, parsed: false });
  });

  it("gives NO_GUESS for an empty or useless reply", () => {
    expect(parseJudgeReply("")).toEqual({ guess: NO_GUESS, confidence: 0, parsed: false });
    expect(parseJudgeReply('{"guess": "", "confidence": 90}')).toEqual({ guess: NO_GUESS, confidence: 0, parsed: false });
    expect(parseJudgeReply("   \n  ")).toEqual({ guess: NO_GUESS, confidence: 0, parsed: false });
  });

  it("clamps and scales confidence", () => {
    expect(parseJudgeReply('{"guess": "x", "confidence": 150}').confidence).toBe(100);
    expect(parseJudgeReply('{"guess": "x", "confidence": -5}').confidence).toBe(0);
    expect(parseJudgeReply('{"guess": "x", "confidence": 0.85}').confidence).toBe(85);
    expect(parseJudgeReply('{"guess": "x", "confidence": "90%"}').confidence).toBe(90);
    expect(parseJudgeReply('{"guess": "x", "confidence": "high"}').confidence).toBe(0);
    expect(parseJudgeReply('{"guess": "x"}').confidence).toBe(0);
  });

  it("trims quotes, trailing punctuation, extra spaces, and long guesses", () => {
    expect(parseJudgeReply('{"guess": "  \\"a   dragon\\".  ", "confidence": 60}').guess).toBe("a dragon");
    const long = parseJudgeReply(JSON.stringify({ guess: "a very long guess that keeps going and going well past the five words it was asked for", confidence: 10 })).guess;
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith(" ")).toBe(false);
  });

  it("skips a think block before the answer", () => {
    expect(parseJudgeReply('<think>It looks like a bird. {"guess": "nope"}</think>{"guess": "a pelican", "confidence": 88}')).toMatchObject({
      guess: "a pelican",
      confidence: 88,
    });
  });

  it("redacts model and maker names, so a guess cannot break the blind", () => {
    expect(parseJudgeReply('{"guess": "Google logo on a drum", "confidence": 40}', blindRedactor()).guess).toBe("??? logo on a drum");
  });
});

describe("judgeDrawing", () => {
  it("asks for structured JSON with the image and the fixed prompt", async () => {
    const fake = fakeClient({ draw: () => ({}), judge: () => '{"guess": "a fox", "confidence": 77}' });
    const result = await judgeDrawing(fake.client, "gemma-4-26b-a4b-it", PNG, new AbortController().signal);
    expect(result).toMatchObject({ guess: "a fox", confidence: 77, parsed: true });
    const body = fake.requests[0].body as { model: string; temperature: number; response_format: unknown; messages: { content: { type: string; text?: string; image_url?: { url: string } }[] }[] };
    expect(body.model).toBe("gemma-4-26b-a4b-it");
    expect(body.temperature).toBe(0);
    expect(body.response_format).toBeDefined();
    const parts = body.messages[0].content;
    expect(parts.find((p) => p.type === "text")?.text).toBe(JUDGE_PROMPT);
    expect(parts.find((p) => p.type === "image_url")?.image_url?.url).toMatch(/^data:image\/png;base64,/);
  });

  it("never tells the judge the prompt", async () => {
    const fake = fakeClient({ draw: () => ({}) });
    await judgeDrawing(fake.client, "gemma-4-26b-a4b-it", PNG, new AbortController().signal);
    expect(JSON.stringify(fake.requests[0].body)).not.toMatch(/pelican|octopus|lighthouse/i);
  });

  it("asks again without structured output after HTTP 400", async () => {
    const fake = fakeClient({ draw: () => ({}), judge: (structured) => (structured ? apiError(400, "response_format not supported") : '```json\n{"guess": "a whale", "confidence": 66}\n```') });
    const result = await judgeDrawing(fake.client, "gemma-4-26b-a4b-it", PNG, new AbortController().signal);
    expect(result).toMatchObject({ guess: "a whale", confidence: 66 });
    expect(fake.requests).toHaveLength(2);
  });

  it("throws on other failures, so the caller can show NO_GUESS", async () => {
    const fake = fakeClient({ draw: () => ({}), judge: () => apiError(429, "Rate limit reached for requests") });
    await expect(judgeDrawing(fake.client, "gemma-4-26b-a4b-it", PNG, new AbortController().signal)).rejects.toThrow(/429/);
    expect(fake.requests).toHaveLength(1);
  });
});
