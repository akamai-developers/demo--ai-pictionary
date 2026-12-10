import { describe, expect, it } from "vitest";
import {
  CARDS_SHOWN,
  MAX_PICKER_PROMPT_CHARS,
  PROMPT_CARDS,
  SUBJECTS,
  TWISTS,
  dealCards,
  getCard,
  randomPrompt,
  remixPrompt,
} from "@config/prompts";

/** Deterministic random source for tests. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("prompt config", () => {
  it("has at least 12 cards, 8 subjects, 8 twists, and shows 6 cards at a time", () => {
    expect(PROMPT_CARDS.length).toBeGreaterThanOrEqual(12);
    expect(SUBJECTS).toHaveLength(8);
    expect(TWISTS).toHaveLength(8);
    expect(CARDS_SHOWN).toBe(6);
  });

  it("has unique ids and texts", () => {
    for (const list of [PROMPT_CARDS, SUBJECTS, TWISTS]) {
      const ids = list.map((item) => item.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
    expect(new Set(PROMPT_CARDS.map((c) => c.text.toLowerCase())).size).toBe(PROMPT_CARDS.length);
  });

  it("keeps every card and every remix short enough for one headline line", () => {
    for (const card of PROMPT_CARDS) expect(card.text.length).toBeLessThanOrEqual(MAX_PICKER_PROMPT_CHARS);
    for (const subject of SUBJECTS) {
      for (const twist of TWISTS) {
        const prompt = remixPrompt(subject.id, twist.id);
        expect(prompt).not.toBeNull();
        expect(prompt!.length).toBeLessThanOrEqual(MAX_PICKER_PROMPT_CHARS);
      }
    }
  });

  it("builds remix prompts with the right article", () => {
    expect(remixPrompt("pelican", "firewall")).toBe("A pelican surfing a firewall");
    expect(remixPrompt("astronaut", "espresso")).toBe("An astronaut drinking espresso");
    expect(remixPrompt("nope", "firewall")).toBeNull();
    expect(remixPrompt("pelican", "nope")).toBeNull();
  });

  it("deals distinct cards and avoids the ones on screen when it can", () => {
    const first = dealCards(seeded(1));
    expect(first).toHaveLength(CARDS_SHOWN);
    expect(new Set(first.map((c) => c.id)).size).toBe(CARDS_SHOWN);

    const second = dealCards(seeded(2), CARDS_SHOWN, first.map((c) => c.id));
    const overlap = second.filter((c) => first.some((f) => f.id === c.id));
    expect(overlap).toHaveLength(0);
  });

  it("deals repeats only when there are not enough fresh cards", () => {
    const avoidAllButTwo = PROMPT_CARDS.slice(2).map((c) => c.id);
    const dealt = dealCards(seeded(3), CARDS_SHOWN, avoidAllButTwo);
    expect(dealt).toHaveLength(CARDS_SHOWN);
    expect(dealt.slice(0, 2).map((c) => c.id).sort()).toEqual(PROMPT_CARDS.slice(0, 2).map((c) => c.id).sort());
  });

  it("finds cards by id and makes random prompts from the picker vocabulary", () => {
    expect(getCard("pelican-bicycle")?.text).toBe("A pelican riding a bicycle");
    const random = seeded(4);
    for (let i = 0; i < 50; i++) {
      const prompt = randomPrompt(random);
      expect(prompt.length).toBeGreaterThan(0);
      expect(prompt.length).toBeLessThanOrEqual(MAX_PICKER_PROMPT_CHARS);
    }
  });
});
