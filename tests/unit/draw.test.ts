import type { ChatCompletionChunk } from "openai/resources/chat/completions";
import { describe, expect, it } from "vitest";
import { ARENA_TIMINGS, DRAW } from "@config/arena";
import { AKAMAI_MODELS, drawModels } from "@config/models";
import { chunkToDelta, drawRequestBody, drawSettings, toDeltas } from "@/server/inference/draw";
import { DRAW_SYSTEM_PROMPT, drawUserMessage } from "@/server/inference/prompt";

function chunk(delta: Record<string, unknown>, extra: Partial<ChatCompletionChunk> = {}, finish: string | null = null): ChatCompletionChunk {
  return {
    id: "c",
    object: "chat.completion.chunk",
    created: 0,
    model: "m",
    choices: [{ index: 0, delta: delta as ChatCompletionChunk.Choice.Delta, finish_reason: finish as ChatCompletionChunk.Choice["finish_reason"] }],
    ...extra,
  };
}

describe("draw settings", () => {
  it("uses the defaults when a model sets nothing", () => {
    expect(drawSettings({})).toEqual({ maxTokens: DRAW.maxTokens, firstTokenTimeoutMs: ARENA_TIMINGS.firstTokenTimeoutMs, extraBody: {} });
  });

  it("takes each catalog override", () => {
    expect(drawSettings({ request: { maxTokens: 900, firstTokenTimeoutMs: 5_000, extraBody: { reasoning_effort: "low" } } })).toEqual({
      maxTokens: 900,
      firstTokenTimeoutMs: 5_000,
      extraBody: { reasoning_effort: "low" },
    });
  });

  it("gives every drawing model a budget and a first-token timeout inside the draw cap", () => {
    for (const model of drawModels()) {
      const settings = drawSettings(model);
      expect(settings.maxTokens, model.id).toBeGreaterThan(0);
      expect(settings.firstTokenTimeoutMs, model.id).toBeLessThan(ARENA_TIMINGS.drawCapMs);
    }
  });

  it("only uses request fields that the endpoint was tested with", () => {
    const allowed = new Set(["chat_template_kwargs", "reasoning_effort", "temperature", "top_p"]);
    for (const model of AKAMAI_MODELS) {
      for (const key of Object.keys(model.request?.extraBody ?? {})) expect(allowed.has(key), `${model.id}: ${key}`).toBe(true);
    }
  });
});

describe("drawRequestBody", () => {
  it("streams with usage, the shared system prompt, and the prompt as the user message", () => {
    const body = drawRequestBody("glm-5.3", "A fox wearing headphones", drawSettings({}));
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true, continuous_usage_stats: true });
    expect(body.max_tokens).toBe(DRAW.maxTokens);
    expect(body.messages).toEqual([
      { role: "system", content: DRAW_SYSTEM_PROMPT },
      { role: "user", content: drawUserMessage("A fox wearing headphones") },
    ]);
  });

  it("lets extra fields in but never lets them replace the model, messages, streaming, or budget", () => {
    const settings = { maxTokens: 900, firstTokenTimeoutMs: 8_000, extraBody: { model: "other", stream: false, messages: [], max_tokens: 99_999, temperature: 0.4 } };
    const body = drawRequestBody("qwen3-8-27b", "A pelican", settings) as unknown as Record<string, unknown>;
    expect(body.model).toBe("qwen3-8-27b");
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBe(900);
    expect((body.messages as unknown[]).length).toBe(2);
    expect(body.temperature).toBe(0.4);
  });
});

describe("the draw prompt", () => {
  it("asks for a 400 by 400 SVG and nothing else", () => {
    expect(DRAW_SYSTEM_PROMPT).toContain('viewBox="0 0 400 400"');
    expect(DRAW_SYSTEM_PROMPT).toMatch(/nothing else/);
    expect(DRAW_SYSTEM_PROMPT).toMatch(/No text/);
  });

  it("names no model or maker, so every model gets the same prompt", () => {
    for (const model of AKAMAI_MODELS) {
      expect(DRAW_SYSTEM_PROMPT.toLowerCase()).not.toContain(model.provider.toLowerCase());
      expect(DRAW_SYSTEM_PROMPT.toLowerCase()).not.toContain(model.name.toLowerCase());
    }
  });
});

describe("chunkToDelta", () => {
  it("reads drawing text, reasoning in either field, running usage, and the finish reason", () => {
    expect(chunkToDelta(chunk({ content: "<svg" }))).toEqual({ content: "<svg" });
    expect(chunkToDelta(chunk({ reasoning: "Plan" }))).toEqual({ reasoning: "Plan" });
    expect(chunkToDelta(chunk({ reasoning_content: "Plan" }))).toEqual({ reasoning: "Plan" });
    expect(chunkToDelta(chunk({ content: "x" }, { usage: { prompt_tokens: 5, completion_tokens: 42, total_tokens: 47 } }))).toEqual({
      content: "x",
      tokens: 42,
    });
    expect(chunkToDelta(chunk({}, {}, "length"))).toEqual({ finishReason: "length" });
  });

  it("reads the usage-only chunk at the end of a stream", () => {
    const last: ChatCompletionChunk = { id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [], usage: { prompt_tokens: 5, completion_tokens: 1029, total_tokens: 1034 } };
    expect(chunkToDelta(last)).toEqual({ tokens: 1029 });
  });

  it("skips chunks that carry nothing", () => {
    expect(chunkToDelta(chunk({ role: "assistant" }))).toBeNull();
    expect(chunkToDelta(chunk({ content: "" }))).toBeNull();
    expect(chunkToDelta(chunk({ content: null, reasoning: null }))).toBeNull();
  });

  it("maps a stream and drops empty chunks", async () => {
    async function* source() {
      yield chunk({ role: "assistant" });
      yield chunk({ reasoning: "Hmm" });
      yield chunk({ content: "<svg>" });
      yield chunk({}, {}, "stop");
    }
    const out = [];
    for await (const delta of toDeltas(source())) out.push(delta);
    expect(out).toEqual([{ reasoning: "Hmm" }, { content: "<svg>" }, { finishReason: "stop" }]);
  });
});
