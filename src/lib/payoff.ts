/**
 * Pure helpers for the end of a match on screen: the judge's verdict, the
 * vote, the reveal, and the leaderboard marks. No React and no DOM, so
 * they are unit tested.
 */

import { NO_GUESS, type LeaderboardRow, type RevealResult, type Side } from "@/shared/protocol";

export function otherSide(side: Side): Side {
  return side === "a" ? "b" : "a";
}

/** A's share of the votes, from 0 to 1. Even (0.5) when nobody has voted. */
export function voteShare(votes: { a: number; b: number }): number {
  const total = votes.a + votes.b;
  return total > 0 ? votes.a / total : 0.5;
}

/** "1 vote", "3 votes". */
export function votesLabel(count: number): string {
  return `${count} ${count === 1 ? "vote" : "votes"}`;
}

/** The judge's guess as the bubble shows it: one line of text, first letter capitalized. */
export function guessText(guess: string): string {
  const text = guess.replace(/\s+/g, " ").trim();
  return text ? text[0].toUpperCase() + text.slice(1) : "No guess";
}

/**
 * True when the judge gave no guess: the call failed, or the reply had
 * nothing in it. There is no verdict, so no MATCH or MISS is shown; a MISS
 * stamp would blame a drawing the judge never saw.
 */
export function isNoGuess(judge: { guess: string; confidence: number }): boolean {
  return judge.guess === NO_GUESS && judge.confidence === 0;
}

/** Similarity (0 to 1) as a whole percent, "82%". */
export function percent(similarity: number): string {
  const value = Number.isFinite(similarity) ? Math.round(Math.min(1, Math.max(0, similarity)) * 100) : 0;
  return `${value}%`;
}

/** What the verdict lines need. A reveal and a stored match (PublicMatch) both have it. */
export interface Outcome {
  a: { dnf: boolean };
  b: { dnf: boolean };
  winner: Side;
  decidedBy: "crowd" | "judge";
}

/** True when neither side produced a drawing. There is no winner to show. */
export function noWinner(outcome: Pick<Outcome, "a" | "b">): boolean {
  return outcome.a.dnf && outcome.b.dnf;
}

/** The line under WINNER that says what decided the match. */
export function decidedByLine(outcome: Outcome, votes: { a: number; b: number }): string {
  const winner = outcome.winner;
  const loser = otherSide(winner);
  if (noWinner(outcome)) return "Neither drawing finished";
  if (outcome[loser].dnf) return "The other side did not finish";
  // One vote is the tap at the booth. More than one comes in only when the server could not tell
  // the booth's tap from anyone else's (Docker with no token saved), so the vote ran its full time.
  if (outcome.decidedBy === "crowd") return votes.a + votes.b === 1 ? "Your pick" : `Voted ${votes[winner]} to ${votes[loser]}`;
  if (votes.a > 0 && votes.a === votes.b) return `Judge's pick, votes tied ${votes.a} to ${votes.b}`;
  return "Judge's pick";
}

/** How a model in the match just played shows on the leaderboard. */
export interface RowMark {
  result: "won" | "lost";
  /** Rating change from this match. Null when the board did not update (replay matches are not rated). */
  ratingDelta: number | null;
  /** Places gained (positive) or lost (negative). Null when the board did not update. */
  rankDelta: number | null;
}

/**
 * Marks for the leaderboard rows of the two models in the revealed match.
 * `before` is the board as it was before this match's update, or null when
 * the board did not change. A model with no drawing that lost is still
 * marked; when neither side finished, nothing is marked.
 */
export function towerMarks(
  rows: readonly LeaderboardRow[],
  before: readonly LeaderboardRow[] | null,
  reveal: RevealResult | null,
): Record<string, RowMark> {
  if (!reveal || noWinner(reveal)) return {};
  const marks: Record<string, RowMark> = {};
  for (const side of ["a", "b"] as const) {
    const modelId = reveal[side].modelId;
    const now = rows.find((row) => row.modelId === modelId);
    const then = before?.find((row) => row.modelId === modelId);
    const changed = now !== undefined && then !== undefined;
    marks[modelId] = {
      result: side === reveal.winner ? "won" : "lost",
      ratingDelta: changed ? Math.round((now.rating - then.rating) * 10) / 10 : null,
      rankDelta: changed ? then.rank - now.rank : null,
    };
  }
  return marks;
}

/** "+12", "-8.5", "0". Rating deltas on the board. */
export function signedDelta(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const text = Number.isInteger(rounded) ? String(Math.abs(rounded)) : Math.abs(rounded).toFixed(1);
  if (rounded > 0) return `+${text}`;
  if (rounded < 0) return `-${text}`;
  return "0";
}

/**
 * Text color that reads on a solid background of `hex`: the page's dark
 * ink on light colors, white on dark ones. Model accent colors range from
 * pale cyan to deep blue.
 */
export function readableOn(hex: string): string {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return "#FFFFFF";
  const value = parseInt(match[1], 16);
  const channel = (shift: number) => {
    const c = ((value >> shift) & 0xff) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0);
  // Contrast with white vs. with the dark ink #070B14 (luminance about 0.004): pick the larger.
  const withWhite = 1.05 / (luminance + 0.05);
  const withInk = (luminance + 0.05) / 0.054;
  return withInk >= withWhite ? "#070B14" : "#FFFFFF";
}

/** `hex` with an alpha channel, for tinted backgrounds. `alpha` 0 to 1. */
export function withAlpha(hex: string, alpha: number): string {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const base = match ? match[1] : "8892A6";
  const a = Math.round(Math.min(1, Math.max(0, alpha)) * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${base}${a}`;
}
