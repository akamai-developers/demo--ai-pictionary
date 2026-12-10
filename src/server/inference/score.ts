/**
 * Scores the judge's guess against the prompt.
 *
 * A guess is a MATCH when it names what the drawing is of. "Red octopus"
 * for "An octopus playing the drums" is a MATCH. "Spider playing drums" is
 * not, even though it shares more words. Plain prompt-to-guess similarity
 * gets that backwards, so the score mixes two cosines from the embedding
 * model:
 *
 *   raw = promptWeight * cos(guess, prompt) + (1 - promptWeight) * cos(guess, "a " + subject)
 *
 * where the subject is the prompt's main noun phrase ("octopus"). The
 * weight and the MATCH threshold are calibrated on labeled pairs (npm run
 * calibrate:judge, docs/calibration.md). If the embedding call fails, a
 * word-overlap score with the same idea takes over.
 *
 * The raw score is mapped to a 0 to 1 display score with the threshold at
 * exactly 0.5, so a MATCH always shows 50% or more and a MISS less.
 */

import { JUDGE } from "@config/arena";
import { EMBEDDING_SCORER_MODEL_ID } from "@config/models";
import { withDeadline, type InferenceClient } from "./client";

export type Scorer = "embedding" | "overlap";

export interface GuessScore {
  /** 0 to 1, for display. */
  similarity: number;
  match: boolean;
  /** The mixed cosine, or the word-overlap score. */
  raw: number;
  scorer: Scorer;
}

export interface ScoreScale {
  floor: number;
  threshold: number;
  ceiling: number;
}

export const EMBEDDING_SCALE: ScoreScale = {
  floor: JUDGE.displayFloor,
  threshold: JUDGE.matchThreshold,
  ceiling: JUDGE.displayCeiling,
};

export const OVERLAP_SCALE: ScoreScale = { floor: 0, threshold: JUDGE.overlapThreshold, ceiling: 1 };

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Raw score to display score: floor is 0, threshold is 0.5, ceiling is 1, linear in between. */
export function displaySimilarity(raw: number, scale: ScoreScale): number {
  if (!Number.isFinite(raw) || raw <= scale.floor) return 0;
  if (raw >= scale.ceiling) return 1;
  if (raw < scale.threshold) return round3((0.5 * (raw - scale.floor)) / (scale.threshold - scale.floor));
  return round3(0.5 + (0.5 * (raw - scale.threshold)) / (scale.ceiling - scale.threshold));
}

export function scoreFromRaw(raw: number, scorer: Scorer): GuessScore {
  const scale = scorer === "embedding" ? EMBEDDING_SCALE : OVERLAP_SCALE;
  return { similarity: displaySimilarity(raw, scale), match: raw >= scale.threshold, raw: round3(raw), scorer };
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

/** The mixed embedding score. */
export function mixCosines(promptCosine: number, subjectCosine: number, promptWeight: number = JUDGE.promptWeight): number {
  return promptWeight * promptCosine + (1 - promptWeight) * subjectCosine;
}

/** Words that end the subject: prepositions and joiners. Verbs ending in -ing end it too. */
const SUBJECT_STOPS = new Set(
  "in on with at from under over inside near by of into onto through and who that which while as for to against beside behind above below across around".split(
    " ",
  ),
);

/**
 * The prompt's main subject: the words after a leading article, up to the
 * first preposition or -ing verb. "A samurai frog on a skateboard" gives
 * "samurai frog"; "A cyber-raccoon DJing a rave" gives "cyber-raccoon".
 * Custom prompts that do not fit the pattern give their first few words.
 */
export function promptSubject(prompt: string): string {
  const words = prompt.trim().replace(/[.!?]+$/, "").split(/\s+/).filter(Boolean);
  let i = words.length > 1 && /^(a|an|the)$/i.test(words[0]) ? 1 : 0;
  const subject: string[] = [];
  for (; i < words.length && subject.length < 4; i++) {
    const bare = words[i].toLowerCase().replace(/[^\p{L}\p{N}-]/gu, "");
    if (subject.length > 0 && (SUBJECT_STOPS.has(bare) || (bare.length > 4 && bare.endsWith("ing")))) break;
    subject.push(words[i]);
  }
  return subject.join(" ") || prompt.trim();
}

/** Lowercase, one space between words, no closing punctuation. */
export function embeddingText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").replace(/[.!?]+$/, "").trim();
}

/** The prompt as the embedding model sees it. */
export function promptEmbeddingText(prompt: string): string {
  return embeddingText(prompt);
}

/** The subject as the embedding model sees it: "an octopus". The article scored better than the bare noun. */
export function subjectEmbeddingText(subject: string): string {
  const text = embeddingText(subject);
  return /^[aeiou]/.test(text) ? `an ${text}` : `a ${text}`;
}

/** The judge's guess as the embedding model sees it. */
export function guessEmbeddingText(guess: string): string {
  return embeddingText(guess);
}

const STOPWORDS = new Set(
  "a an the of in on at to with and or from into onto over under by for its it his her their is are while as".split(" "),
);

/** Content words, lowercased, with a light stem: "riding" and "rides" both become "rid". */
export function contentWords(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words
    .filter((word) => !STOPWORDS.has(word))
    .map((word) => (word.length > 4 ? word.replace(/(ing|es|s)$/, "") : word));
}

/**
 * Fallback score from words alone: 0.6 for the share of the subject's words
 * found in the guess, plus 0.4 for the share of all the prompt's words. A
 * guess that names the subject passes the 0.5 threshold; one that names
 * only the rest of the scene does not.
 */
export function overlapScore(prompt: string, guess: string): number {
  const found = new Set(contentWords(guess));
  const share = (words: string[]) => {
    const unique = [...new Set(words)];
    return unique.length === 0 ? 0 : unique.filter((word) => found.has(word)).length / unique.length;
  };
  return 0.6 * share(contentWords(promptSubject(prompt))) + 0.4 * share(contentWords(prompt));
}

export async function embedTexts(
  client: InferenceClient,
  texts: string[],
  signal: AbortSignal,
  timeoutMs: number = JUDGE.embedTimeoutMs,
): Promise<number[][]> {
  // A deadline for the whole call: the SDK's `timeout` does not cover an error response's body (see withDeadline).
  const response = await client.embeddings.create(
    { model: EMBEDDING_SCORER_MODEL_ID, input: texts, encoding_format: "float" },
    { signal: withDeadline(signal, timeoutMs).signal, timeout: timeoutMs },
  );
  const vectors = [...response.data].sort((x, y) => x.index - y.index).map((item) => item.embedding);
  if (vectors.length !== texts.length) throw new Error(`Expected ${texts.length} embeddings, got ${vectors.length}.`);
  return vectors;
}

/**
 * Scores every guess against the prompt in one embedding call. A null guess
 * gets a null score. Falls back to word overlap when there is no client or
 * the call fails. Never throws.
 */
export async function scoreGuesses(
  client: InferenceClient | null,
  prompt: string,
  guesses: readonly (string | null)[],
  signal: AbortSignal,
): Promise<(GuessScore | null)[]> {
  const present = guesses.filter((guess): guess is string => guess !== null);
  if (present.length === 0) return guesses.map(() => null);
  if (client) {
    try {
      const texts = [promptEmbeddingText(prompt), subjectEmbeddingText(promptSubject(prompt)), ...present.map(guessEmbeddingText)];
      const [promptVector, subjectVector, ...guessVectors] = await embedTexts(client, texts, signal);
      let next = 0;
      return guesses.map((guess) => {
        if (guess === null) return null;
        const vector = guessVectors[next++];
        return scoreFromRaw(mixCosines(cosine(promptVector, vector), cosine(subjectVector, vector)), "embedding");
      });
    } catch {
      // Word overlap below.
    }
  }
  return guesses.map((guess) => (guess === null ? null : scoreFromRaw(overlapScore(prompt, guess), "overlap")));
}
