/**
 * The blind redactor: what a chatty model writes about itself must not
 * reach a screen before the reveal.
 */
import { describe, expect, it } from "vitest";
import { AKAMAI_MODELS } from "@config/models";
import { PROMPT_CARDS } from "@config/prompts";
import { blindRedactor, REDACTED_TEXT, redactText } from "@/server/svg/redact";
import { REPLAYS } from "../helpers/arena";

const redact = blindRedactor();
const clean = (text: string) => redactText(text, redact);

/** Only "???" and ordinary words are left: no part of a name, version, or size. */
function expectGone(text: string, leftover: RegExp = /qwen|deep|seek|gpt|oss|glm|kimi|gemma|nemotron|nvidia|google|openai|moonshot|\d/i) {
  const out = clean(text);
  expect(out, text).toContain(REDACTED_TEXT);
  expect(out, text).not.toMatch(leftover);
}

describe("blindRedactor", () => {
  it("removes every catalog id, name, and provider", () => {
    for (const model of AKAMAI_MODELS) {
      for (const text of [model.id, model.name, model.provider, model.id.toUpperCase(), model.name.toLowerCase()]) {
        expect(clean(`I am ${text}.`), text).toBe(`I am ${REDACTED_TEXT}.`);
      }
    }
  });

  it("leaves no telling tail after a name", () => {
    expectGone("Qwen3.5-9B");
    expectGone("I am Qwen 3.5 9B and I will draw");
    expectGone("deepseek-v4-pro");
    expectGone("DeepSeek V4.1 Flash here");
    expectGone("nvidia/Nemotron-3-Ultra");
    expectGone("nvidia/Nemotron-3.5-Super-VL");
    expectGone("I am Nemotron Super, a VL model");
    expectGone("deepseek-v4.1-flash-1017");
    expectGone("DeepSeek V4.1 Flash (1017) here");
    expectGone("gpt-oss:120b");
    expectGone("GPT-4o");
    expectGone("kimi-k3");
    expectGone("Kimi K3");
    expectGone("glm-5.3-flash");
    expect(clean("Gemma 4 26B (A4B) draws")).not.toMatch(/gemma|26|a4b/i);
  });

  it("finds a name in any spacing and case", () => {
    for (const text of ["Deep Seek", "deep-seek", "DEEP_SEEK", "Open AI", "open-ai", "Moonshot-AI", "moonshotai", "Chat GPT", "chat-gpt", "Z.AI", "z.ai"]) {
      expect(clean(`made by ${text}!`), text).toBe(`made by ${REDACTED_TEXT}!`);
    }
  });

  it("knows what else the makers and families are called", () => {
    for (const text of ["ChatGPT", "Alibaba Cloud", "Tongyi Qianwen", "Zhipu AI", "ChatGLM", "DeepMind", "Gemini", "QwenLM", "DeepSeekAI", "deepseek-ai", "zai-org"]) {
      expect(clean(`I am ${text}`), text).not.toMatch(/chatgpt|alibaba|tongyi|qianwen|zhipu|glm|deepmind|gemini|qwen|deepseek|zai/i);
    }
  });

  it("finds a name set against Chinese text", () => {
    expect(clean("我是Qwen")).toBe(`我是${REDACTED_TEXT}`);
    expect(clean("我是DeepSeek开发的模型")).toBe(`我是${REDACTED_TEXT}开发的模型`);
    expect(clean("我是通义千问")).toBe(`我是${REDACTED_TEXT}`);
    expect(clean("由智谱开发")).toBe(`由${REDACTED_TEXT}开发`);
  });

  it("removes a size that says what it is", () => {
    expect(clean("As a 27B model I draw fast")).toBe(`As a ${REDACTED_TEXT} I draw fast`);
    expect(clean("with 120B parameters")).toBe(`with ${REDACTED_TEXT}`);
    expect(clean("my 9 billion parameters")).toBe(`my ${REDACTED_TEXT}`);
    // A number that is not a catalog size, or says nothing about a model, stays.
    expect(clean("a 9B pencil and 27 birds")).toBe("a 9B pencil and 27 birds");
    expect(clean("a 1.27B model")).toBe("a 1.27B model");
  });

  it("finds a name written with any dash, a middle dot, a comma, or a possessive", () => {
    // Models write the non-breaking hyphen on their own.
    expectGone("gpt\u2011oss\u2011120b");
    expectGone("Qwen3.5\u20119B");
    expectGone("Nemotron\u20113\u2011Ultra");
    expectGone("Kimi\u2011K3");
    expectGone("Qwen 3.5 \u2013 9B");
    expectGone("Qwen\u00B73.5\u00B79B");
    expect(clean("Deep\u2011Seek and Open\u2011AI")).toBe(`${REDACTED_TEXT} and ${REDACTED_TEXT}`);
    expectGone("DeepSeek's V4 Pro");
    expectGone("DeepSeek\u2019s V4 Pro");
    expectGone("Gemma 4 (26B, A4B)");
    expectGone("google/gemma-4-26b-it");
  });

  it("finds a maker glued to the next word", () => {
    for (const text of ["ZhipuAI", "zhipuai", "AlibabaCloud", "QwenAI", "GoogleAI", "GoogleDeepMind", "Google DeepMind", "Zhipu AI", "bigmodel"]) {
      expect(clean(`made by ${text} in 2026`), text).toBe(`made by ${REDACTED_TEXT} in 2026`);
    }
    expect(clean("由阿里开发")).toBe(`由${REDACTED_TEXT}开发`);
  });

  it("removes a catalog size or a model's own token standing alone", () => {
    expect(clean("I have 27B weights")).toBe(`I have ${REDACTED_TEXT} weights`);
    expect(clean("a 120B open-weight model")).toBe(`a ${REDACTED_TEXT} open-weight model`);
    expect(clean("the 26B variant")).toBe(`the ${REDACTED_TEXT} variant`);
    expect(clean("Kimi, the K3 model")).not.toMatch(/kimi|k3/i);
    expect(clean("the A4B build")).toBe(`the ${REDACTED_TEXT} build`);
    // Not a color, a decimal, a longer number, or a count of birds.
    for (const text of ["#27b and #120b", "1.27B", "127B", "27 birds", "a 9B pencil", "K2 and V4 engines"]) expect(clean(text), text).toBe(text);
  });

  it("does not make a name out of the end of one sentence and the start of the next", () => {
    for (const text of ["The water is deep. Seek contrast", "Keep it open. AI drawings", "x, y, z. AI is next", "the sea is deep. Seek shelter"]) {
      expect(clean(text), text).toBe(text);
    }
    expect(clean("no chat. GPT is not needed")).toBe(`no chat. ${REDACTED_TEXT} is not needed`);
    // A full stop inside a name still joins it.
    expectGone("glm-5.3-flash");
    expectGone("Z.ai");
  });

  it("finds a name after a control character or beside a circled letter", () => {
    expect(clean("Q\u0001wen")).toBe(REDACTED_TEXT);
    // Each pass finds one: the plain text has "Qwen", the folded text has "Kimi".
    expect(clean("Qwen\u24D0 and \uFF2B\uFF49\uFF4D\uFF49")).toBe(`${REDACTED_TEXT}a and ${REDACTED_TEXT}`);
    // Text with no name in it keeps its own characters.
    expect(clean("Acme\u2122 \uFF21")).toBe("Acme\u2122 \uFF21");
  });

  it("sees through fullwidth letters and invisible characters", () => {
    expect(clean("Ｑｗｅｎ")).toBe(REDACTED_TEXT);
    expect(clean("Q\u200Bwen")).toBe(REDACTED_TEXT);
    expect(clean("Ki\u00ADmi")).toBe(REDACTED_TEXT);
    expect(clean("G\u2060LM")).toBe(REDACTED_TEXT);
  });

  it("leaves ordinary words alone", () => {
    for (const text of [
      "Gemmasaurus is fine",
      "a kimino and an openair market",
      "a glimmer of gold",
      "the googly eyes",
      "a deep sea diver seeks treasure",
      "an open air concert",
      "a pro at drawing, ultra bright, a flash of light, a super big sun",
      "it is 3 circles and 12 lines",
      "A llama typing on a laptop",
    ]) {
      expect(clean(text), text).toBe(text);
    }
  });

  it("changes no prompt card and no recorded prompt", () => {
    for (const card of PROMPT_CARDS) expect(clean(card.text), card.id).toBe(card.text);
    for (const replay of REPLAYS) expect(clean(replay.prompt), replay.id).toBe(replay.prompt);
  });

  it("stays fast on text built to make a pattern backtrack", () => {
    const hostile = [
      `Qwen${" ".repeat(20_000)}x`,
      `Qwen ${"1.".repeat(10_000)}x`,
      `${"Deep ".repeat(5_000)}Seek`,
      `GPT${"-".repeat(20_000)}`,
      `${"Qwen ".repeat(4_000)}`,
      `Open${"\n".repeat(20_000)}A`,
    ];
    const started = performance.now();
    for (const text of hostile) clean(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("builds a pattern for a catalog with no sizes or aliases", () => {
    const only = blindRedactor([{ ...AKAMAI_MODELS[0], id: "acme-1", name: "Acme One", provider: "Acme Labs", parameterSize: undefined }]);
    expect(redactText("drawn by Acme One of Acme Labs, not Qwen", only)).toBe(`drawn by ${REDACTED_TEXT} of ${REDACTED_TEXT}, not Qwen`);
  });
});
