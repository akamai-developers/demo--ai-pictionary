/**
 * npm run calibrate:judge
 *
 * Calibrates the guess scorer. Embeds every labeled guess and prompt pair
 * in tests/fixtures/judge-pairs.json and finds the threshold that agrees
 * with the labels most often, for the current scorer and for simpler ones
 * it is compared against.
 *
 *   npm run calibrate:judge              print the comparison and every pair's score
 *   npm run calibrate:judge -- --write   also store each pair's current score in the fixture,
 *                                        so a unit test can check JUDGE.matchThreshold with no network
 *
 * The current scorer is the one in src/server/inference/score.ts: a mix of
 * cos(guess, prompt) and cos(guess, subject). Put the chosen weight and
 * threshold in JUDGE (config/arena.ts) and the numbers in docs/calibration.md.
 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { JUDGE } from "@config/arena";
import {
  cosine,
  embedTexts,
  guessEmbeddingText,
  mixCosines,
  promptEmbeddingText,
  promptSubject,
  subjectEmbeddingText,
} from "@/server/inference/score";
import { requireLiveClient } from "./lib/cli";

interface Pair {
  prompt: string;
  guess: string;
  match: boolean;
  source: string;
  score?: number;
}

interface PairFile {
  rule: string;
  sources: Record<string, string>;
  pairs: Pair[];
}

interface Fit {
  threshold: number;
  correct: number;
  margin: number;
}

const FIXTURE = path.resolve("tests/fixtures/judge-pairs.json");
const { values } = parseArgs({ options: { write: { type: "boolean", default: false } } });

/** The threshold that classifies the most pairs correctly. Ties go to the widest margin. */
function bestThreshold(scored: { score: number; match: boolean }[]): Fit {
  const sorted = [...new Set(scored.map((s) => s.score))].sort((x, y) => x - y);
  const candidates = [sorted[0] - 0.01, ...sorted.slice(1).map((v, i) => (v + sorted[i]) / 2), sorted.at(-1)! + 0.01];
  let best: Fit = { threshold: candidates[0], correct: -1, margin: -1 };
  for (const threshold of candidates) {
    const correct = scored.filter((s) => s.score >= threshold === s.match).length;
    const margin = Math.min(...scored.map((s) => Math.abs(s.score - threshold)));
    if (correct > best.correct || (correct === best.correct && margin > best.margin)) best = { threshold, correct, margin };
  }
  return best;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))))];
}

function agree(scores: number[], pairs: Pair[], threshold: number, filter: (p: Pair) => boolean = () => true): string {
  const picked = pairs.map((p, i) => ({ p, s: scores[i] })).filter(({ p }) => filter(p));
  const correct = picked.filter(({ p, s }) => s >= threshold === p.match).length;
  return `${correct}/${picked.length}`;
}

async function main(): Promise<void> {
  const { client } = requireLiveClient("calibrate:judge");
  const file = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as PairFile;
  const pairs = file.pairs;
  console.log(`${pairs.length} labeled pairs: ${pairs.filter((p) => p.match).length} MATCH, ${pairs.filter((p) => !p.match).length} MISS.\n`);

  const texts = [
    ...new Set(pairs.flatMap((p) => [promptEmbeddingText(p.prompt), subjectEmbeddingText(promptSubject(p.prompt)), guessEmbeddingText(p.guess)])),
  ];
  const vectors = new Map<string, number[]>();
  for (let i = 0; i < texts.length; i += 64) {
    const batch = texts.slice(i, i + 64);
    const embedded = await embedTexts(client, batch, AbortSignal.timeout(30_000));
    batch.forEach((text, j) => vectors.set(text, embedded[j]));
  }
  const promptCos = pairs.map((p) => cosine(vectors.get(promptEmbeddingText(p.prompt))!, vectors.get(guessEmbeddingText(p.guess))!));
  const subjectCos = pairs.map((p) =>
    cosine(vectors.get(subjectEmbeddingText(promptSubject(p.prompt)))!, vectors.get(guessEmbeddingText(p.guess))!),
  );

  const scorers: { name: string; scores: number[] }[] = [
    { name: `current: weight ${JUDGE.promptWeight}`, scores: pairs.map((_, i) => mixCosines(promptCos[i], subjectCos[i])) },
    { name: "prompt only", scores: promptCos },
    { name: "subject only", scores: subjectCos },
    ...[0.3, 0.5, 0.6].map((w) => ({ name: `weight ${w}`, scores: pairs.map((_, i) => mixCosines(promptCos[i], subjectCos[i], w)) })),
  ];
  for (const { name, scores } of scorers) {
    const fit = bestThreshold(scores.map((score, i) => ({ score, match: pairs[i].match })));
    console.log(
      `${name.padEnd(20)} best threshold ${fit.threshold.toFixed(3)}: ${fit.correct}/${pairs.length} ` +
        `(${((100 * fit.correct) / pairs.length).toFixed(1)}%), margin ${fit.margin.toFixed(3)}; ` +
        `judge guesses ${agree(scores, pairs, fit.threshold, (p) => p.source === "judge")}, hand-written ${agree(scores, pairs, fit.threshold, (p) => p.source !== "judge")}`,
    );
  }

  const current = scorers[0].scores;
  const configured = JUDGE.matchThreshold;
  console.log(
    `\nCurrent scorer with JUDGE.matchThreshold ${configured}: ${agree(current, pairs, configured)} ` +
      `(judge guesses ${agree(current, pairs, configured, (p) => p.source === "judge")}, hand-written ${agree(current, pairs, configured, (p) => p.source !== "judge")}).`,
  );
  console.log("\nCurrent scorer, highest first (* = disagrees with the configured threshold):");
  const order = pairs.map((p, i) => ({ p, s: current[i], pc: promptCos[i], sc: subjectCos[i] })).sort((x, y) => y.s - x.s);
  for (const { p, s, pc, sc } of order) {
    const wrong = s >= configured !== p.match;
    console.log(
      `  ${wrong ? "*" : " "} ${s.toFixed(3)} (prompt ${pc.toFixed(3)}, subject ${sc.toFixed(3)}) ${p.match ? "MATCH" : "miss "} ` +
        `${p.source.padEnd(5)} ${promptSubject(p.prompt)} | ${p.guess}`,
    );
  }
  const misses = current.filter((_, i) => !pairs[i].match);
  const matches = current.filter((_, i) => pairs[i].match);
  console.log(
    `\nDisplay scale: 10th percentile of MISS ${percentile(misses, 10).toFixed(3)}, 90th percentile of MATCH ` +
      `${percentile(matches, 90).toFixed(3)}. Configured floor ${JUDGE.displayFloor}, ceiling ${JUDGE.displayCeiling}.`,
  );

  if (values.write) {
    file.pairs = pairs.map((p, i) => ({ prompt: p.prompt, guess: p.guess, match: p.match, source: p.source, score: Math.round(current[i] * 10000) / 10000 }));
    fs.writeFileSync(FIXTURE, `${JSON.stringify(file, null, 2)}\n`);
    console.log(`\nWrote current scores to ${path.relative(process.cwd(), FIXTURE)}.`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
