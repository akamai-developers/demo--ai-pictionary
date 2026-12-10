import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { JUDGE } from "@config/arena";
import { PROMPT_CARDS, SUBJECTS, TWISTS } from "@config/prompts";
import {
  cosine,
  displaySimilarity,
  EMBEDDING_SCALE,
  mixCosines,
  OVERLAP_SCALE,
  overlapScore,
  promptSubject,
  scoreFromRaw,
  scoreGuesses,
  subjectEmbeddingText,
} from "@/server/inference/score";
import { apiError, fakeClient } from "../helpers/fake-client";

describe("display score", () => {
  it("puts the floor at 0, the MATCH threshold at 0.5, and the ceiling at 1", () => {
    expect(displaySimilarity(EMBEDDING_SCALE.floor, EMBEDDING_SCALE)).toBe(0);
    expect(displaySimilarity(EMBEDDING_SCALE.threshold, EMBEDDING_SCALE)).toBe(0.5);
    expect(displaySimilarity(EMBEDDING_SCALE.ceiling, EMBEDDING_SCALE)).toBe(1);
    expect(displaySimilarity(0, EMBEDDING_SCALE)).toBe(0);
    expect(displaySimilarity(1, EMBEDDING_SCALE)).toBe(1);
    expect(displaySimilarity(Number.NaN, EMBEDDING_SCALE)).toBe(0);
  });

  it("never disagrees with the stamp: a MATCH shows 50% or more, a MISS less", () => {
    for (let raw = 0; raw <= 1; raw += 0.001) {
      for (const scorer of ["embedding", "overlap"] as const) {
        const score = scoreFromRaw(raw, scorer);
        expect(score.similarity >= 0.5, `${scorer} ${raw}`).toBe(score.match);
      }
    }
  });

  it("rises with the raw score", () => {
    let last = -1;
    for (let raw = 0.3; raw <= 1; raw += 0.01) {
      const shown = displaySimilarity(raw, EMBEDDING_SCALE);
      expect(shown).toBeGreaterThanOrEqual(last);
      last = shown;
    }
  });
});

describe("promptSubject", () => {
  it("finds the subject of the sample prompts", () => {
    expect(promptSubject("A pelican riding a bicycle")).toBe("pelican");
    expect(promptSubject("A T-Rex eating ramen")).toBe("T-Rex");
    expect(promptSubject("A samurai frog on a skateboard")).toBe("samurai frog");
    expect(promptSubject("A whale with a city on its back")).toBe("whale");
    expect(promptSubject("A cyber-raccoon DJing a rave")).toBe("cyber-raccoon");
    expect(promptSubject("A cloud architect juggling planets")).toBe("cloud architect");
    expect(promptSubject("An astronaut walking a dog")).toBe("astronaut");
    expect(promptSubject("The Mona Lisa")).toBe("Mona Lisa");
    expect(promptSubject("The Golden Gate Bridge in fog")).toBe("Golden Gate Bridge");
    expect(promptSubject("Sydney Opera House at dusk")).toBe("Sydney Opera House");
  });

  it("gives every card and every remix a subject that is the start of the prompt", () => {
    const prompts = [...PROMPT_CARDS.map((c) => c.text), ...SUBJECTS.flatMap((s) => TWISTS.map((t) => `${s.phrase} ${t.label}`))];
    for (const prompt of prompts) {
      const subject = promptSubject(prompt);
      expect(subject.length, prompt).toBeGreaterThan(1);
      expect(prompt.replace(/^(A|An|The) /, "").startsWith(subject), prompt).toBe(true);
      const artworkOrLandmark = PROMPT_CARDS.some((card) => card.text === prompt && card.study);
      expect(subject.split(" ").length, prompt).toBeLessThanOrEqual(artworkOrLandmark ? 4 : 2);
    }
  });

  it("handles custom prompts that do not fit the pattern", () => {
    expect(promptSubject("Darth Vader eating a taco")).toBe("Darth Vader");
    expect(promptSubject("Pizza")).toBe("Pizza");
    expect(promptSubject("A king riding a horse")).toBe("king");
    expect(promptSubject("   ")).toBe("");
  });

  it("adds the right article for the embedding text", () => {
    expect(subjectEmbeddingText("Octopus")).toBe("an octopus");
    expect(subjectEmbeddingText("T-Rex")).toBe("a t-rex");
  });
});

describe("overlapScore (fallback when embeddings fail)", () => {
  const prompt = "An octopus playing the drums";

  it("passes a guess that names the subject", () => {
    expect(overlapScore(prompt, "red octopus")).toBeGreaterThanOrEqual(OVERLAP_SCALE.threshold);
    expect(overlapScore(prompt, "octopus playing drums")).toBeCloseTo(1, 5);
  });

  it("fails a guess with the right action but the wrong subject", () => {
    expect(overlapScore(prompt, "spider playing drums")).toBeLessThan(OVERLAP_SCALE.threshold);
    expect(overlapScore(prompt, "a red circle")).toBe(0);
  });
});

describe("scoreGuesses", () => {
  const vectors: Record<string, number[]> = {
    "an octopus playing the drums": [1, 0, 0],
    "an octopus": [0, 1, 0],
    "red octopus": [0.6, 0.8, 0],
    "spider playing drums": [0.9, 0.1, 0.42],
  };

  it("embeds the prompt, its subject, and the guesses in one call, and mixes the two cosines", async () => {
    const fake = fakeClient({ draw: () => ({}), embed: (text) => vectors[text] ?? [0, 0, 1] });
    const [red, spider, none] = await scoreGuesses(fake.client, "An octopus playing the drums", ["Red octopus", "spider playing drums", null], new AbortController().signal);
    expect(fake.requests).toHaveLength(1);
    expect((fake.requests[0].body as { input: string[] }).input).toEqual(["an octopus playing the drums", "an octopus", "red octopus", "spider playing drums"]);
    const expected = mixCosines(cosine([1, 0, 0], [0.6, 0.8, 0]), cosine([0, 1, 0], [0.6, 0.8, 0]));
    expect(red?.raw).toBeCloseTo(expected, 3);
    expect(red?.scorer).toBe("embedding");
    expect(red!.raw).toBeGreaterThan(spider!.raw);
    expect(none).toBeNull();
  });

  it("falls back to word overlap when the embedding call fails", async () => {
    const fake = fakeClient({ draw: () => ({}), embed: () => apiError(503, "unavailable") });
    const [red, spider] = await scoreGuesses(fake.client, "An octopus playing the drums", ["red octopus", "spider playing drums"], new AbortController().signal);
    expect(red).toMatchObject({ scorer: "overlap", match: true });
    expect(spider).toMatchObject({ scorer: "overlap", match: false });
  });

  it("uses word overlap with no client and makes no call for no guesses", async () => {
    expect(await scoreGuesses(null, "A fox wearing headphones", ["orange fox"], new AbortController().signal)).toEqual([
      expect.objectContaining({ scorer: "overlap", match: true }),
    ]);
    const fake = fakeClient({ draw: () => ({}) });
    expect(await scoreGuesses(fake.client, "A fox", [null, null], new AbortController().signal)).toEqual([null, null]);
    expect(fake.requests).toHaveLength(0);
  });
});

describe("calibrated MATCH threshold", () => {
  interface Pair {
    prompt: string;
    guess: string;
    match: boolean;
    source: string;
    score: number;
  }
  const file = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../fixtures/judge-pairs.json"), "utf8")) as { pairs: Pair[] };

  it("was calibrated on at least 30 labeled pairs of both kinds, most from the real judge", () => {
    expect(file.pairs.length).toBeGreaterThanOrEqual(30);
    expect(file.pairs.filter((p) => p.match).length).toBeGreaterThanOrEqual(15);
    expect(file.pairs.filter((p) => !p.match).length).toBeGreaterThanOrEqual(15);
    expect(file.pairs.filter((p) => p.source === "judge").length).toBeGreaterThanOrEqual(30);
    for (const pair of file.pairs) expect(typeof pair.score, `${pair.prompt} | ${pair.guess}`).toBe("number");
  });

  it("agrees with at least 90% of the labels at JUDGE.matchThreshold", () => {
    const correct = file.pairs.filter((p) => p.score >= JUDGE.matchThreshold === p.match).length;
    expect(correct / file.pairs.length).toBeGreaterThanOrEqual(0.9);
  });

  it("keeps the display scale around the threshold", () => {
    expect(JUDGE.displayFloor).toBeLessThan(JUDGE.matchThreshold);
    expect(JUDGE.displayCeiling).toBeGreaterThan(JUDGE.matchThreshold);
    expect(JUDGE.promptWeight).toBeGreaterThan(0);
    expect(JUDGE.promptWeight).toBeLessThan(1);
  });
});
