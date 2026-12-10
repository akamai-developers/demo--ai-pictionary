/**
 * Who wins a match.
 *
 * Judge winner: a side that did not finish loses. Otherwise the higher
 * similarity wins. A tie goes to the higher judge confidence, then to the
 * faster total time.
 *
 * Final winner: the crowd's majority if anyone voted. A tie or no votes
 * goes to the judge's pick. A side that did not finish never wins while the
 * other side has a drawing, whatever the votes say.
 */

import type { Side } from "@/shared/protocol";

export interface SideScore {
  dnf: boolean;
  /** Display similarity, 0 to 1. Null when the side was not judged. */
  similarity: number | null;
  confidence: number | null;
  elapsedMs: number;
}

function compare(a: SideScore, b: SideScore): number {
  if (a.dnf !== b.dnf) return a.dnf ? 1 : -1;
  // Compare at display precision, so two equal-looking scores tie.
  const simA = Math.round((a.similarity ?? -1) * 1000);
  const simB = Math.round((b.similarity ?? -1) * 1000);
  if (simA !== simB) return simB - simA;
  const confA = a.confidence ?? -1;
  const confB = b.confidence ?? -1;
  if (confA !== confB) return confB - confA;
  return a.elapsedMs - b.elapsedMs;
}

export function judgeWinner(a: SideScore, b: SideScore): Side {
  return compare(a, b) <= 0 ? "a" : "b";
}

export interface FinalResult {
  winner: Side;
  decidedBy: "crowd" | "judge";
}

export function finalWinner(
  judgePick: Side,
  votes: { a: number; b: number },
  dnf: { a: boolean; b: boolean } = { a: false, b: false },
): FinalResult {
  if (dnf.a !== dnf.b) return { winner: dnf.a ? "b" : "a", decidedBy: "judge" };
  if (votes.a !== votes.b) return { winner: votes.a > votes.b ? "a" : "b", decidedBy: "crowd" };
  return { winner: judgePick, decidedBy: "judge" };
}
