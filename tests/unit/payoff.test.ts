import { describe, expect, it } from "vitest";
import {
  decidedByLine,
  guessText,
  isNoGuess,
  noWinner,
  otherSide,
  percent,
  readableOn,
  signedDelta,
  towerMarks,
  voteShare,
  votesLabel,
  withAlpha,
} from "@/lib/payoff";
import type { LeaderboardRow, RevealCard, RevealResult } from "@/shared/protocol";

function card(modelId: string, dnf = false): RevealCard {
  return {
    modelId,
    name: modelId,
    provider: "P",
    tier: "fast",
    accentColor: "#00D1FF",
    telemetry: { ttftMs: 100, firstStrokeMs: 200, elapsedMs: 5_000, tokens: 900, tokensPerSec: 180 },
    dnf,
  };
}

function reveal(overrides: Partial<RevealResult> = {}): RevealResult {
  return { a: card("x"), b: card("y"), winner: "a", decidedBy: "judge", shareId: null, ...overrides };
}

function row(modelId: string, rank: number, rating: number): LeaderboardRow {
  return {
    rank,
    modelId,
    name: modelId,
    provider: "P",
    accentColor: "#123456",
    rating,
    wins: 1,
    losses: 1,
    matches: 2,
    avgTtftMs: null,
    avgTokensPerSec: null,
  };
}

describe("votes", () => {
  it("splits even with no votes and follows the tally after", () => {
    expect(voteShare({ a: 0, b: 0 })).toBe(0.5);
    expect(voteShare({ a: 3, b: 1 })).toBe(0.75);
    expect(voteShare({ a: 0, b: 4 })).toBe(0);
    expect(votesLabel(1)).toBe("1 vote");
    expect(votesLabel(0)).toBe("0 votes");
    expect(votesLabel(7)).toBe("7 votes");
  });
});

describe("the judge's verdict on screen", () => {
  it("capitalizes the guess and keeps it on one line", () => {
    expect(guessText("lighthouse in a storm")).toBe("Lighthouse in a storm");
    expect(guessText("  a\n white   bird ")).toBe("A white bird");
    expect(guessText("   ")).toBe("No guess");
  });

  it("knows a judge that never answered: no verdict to stamp", () => {
    expect(isNoGuess({ guess: "No guess", confidence: 0 })).toBe(true);
    expect(isNoGuess({ guess: "No guess", confidence: 40 })).toBe(false);
    expect(isNoGuess({ guess: "a red balloon", confidence: 0 })).toBe(false);
  });

  it("shows similarity as a whole percent, clamped", () => {
    expect(percent(0.824)).toBe("82%");
    expect(percent(1)).toBe("100%");
    expect(percent(0)).toBe("0%");
    expect(percent(1.4)).toBe("100%");
    expect(percent(-0.2)).toBe("0%");
    expect(percent(Number.NaN)).toBe("0%");
  });
});

describe("decidedByLine", () => {
  it("says the pick was yours when the booth's tap was the only vote", () => {
    expect(decidedByLine(reveal({ winner: "b", decidedBy: "crowd" }), { a: 0, b: 1 })).toBe("Your pick");
    expect(decidedByLine(reveal({ winner: "a", decidedBy: "crowd" }), { a: 1, b: 0 })).toBe("Your pick");
  });

  it("gives the score when more than one vote came in, winner first", () => {
    expect(decidedByLine(reveal({ winner: "b", decidedBy: "crowd" }), { a: 2, b: 5 })).toBe("Voted 5 to 2");
    expect(decidedByLine(reveal({ winner: "a", decidedBy: "crowd" }), { a: 2, b: 0 })).toBe("Voted 2 to 0");
  });

  it("names the judge, and says when the votes tied", () => {
    expect(decidedByLine(reveal(), { a: 0, b: 0 })).toBe("Judge's pick");
    expect(decidedByLine(reveal(), { a: 2, b: 2 })).toBe("Judge's pick, votes tied 2 to 2");
  });

  it("says when the other side did not finish, and when neither did", () => {
    expect(decidedByLine(reveal({ b: card("y", true) }), { a: 0, b: 0 })).toBe("The other side did not finish");
    const both = reveal({ a: card("x", true), b: card("y", true) });
    expect(noWinner(both)).toBe(true);
    expect(decidedByLine(both, { a: 0, b: 0 })).toBe("Neither drawing finished");
  });

  it("flips sides", () => {
    expect(otherSide("a")).toBe("b");
    expect(otherSide("b")).toBe("a");
  });
});

describe("towerMarks", () => {
  it("marks the two models with their rating and rank change after a live update", () => {
    const before = [row("x", 1, 1510), row("z", 2, 1505), row("y", 3, 1500)];
    const after = [row("y", 1, 1513), row("z", 2, 1505), row("x", 3, 1497)];
    const marks = towerMarks(after, before, reveal({ winner: "b" }));
    expect(marks).toEqual({
      x: { result: "lost", ratingDelta: -13, rankDelta: -2 },
      y: { result: "won", ratingDelta: 13, rankDelta: 2 },
    });
  });

  it("marks only the result when the board did not change (replay matches)", () => {
    const rows = [row("x", 1, 1510), row("y", 2, 1500)];
    expect(towerMarks(rows, null, reveal())).toEqual({
      x: { result: "won", ratingDelta: null, rankDelta: null },
      y: { result: "lost", ratingDelta: null, rankDelta: null },
    });
  });

  it("marks nothing before a reveal or when neither side finished", () => {
    const rows = [row("x", 1, 1510), row("y", 2, 1500)];
    expect(towerMarks(rows, null, null)).toEqual({});
    expect(towerMarks(rows, null, reveal({ a: card("x", true), b: card("y", true) }))).toEqual({});
  });
});

describe("number and color helpers", () => {
  it("signs rating deltas with one decimal at most", () => {
    expect(signedDelta(12)).toBe("+12");
    expect(signedDelta(12.04)).toBe("+12");
    expect(signedDelta(-8.46)).toBe("-8.5");
    expect(signedDelta(0.01)).toBe("0");
  });

  it("picks dark text on light accents and white on dark ones", () => {
    expect(readableOn("#00D1FF")).toBe("#070B14");
    expect(readableOn("#FFC83D")).toBe("#070B14");
    expect(readableOn("#2563EB")).toBe("#FFFFFF");
    // Purple reads better in dark ink (4.9:1) than in white (4.0:1).
    expect(readableOn("#A855F7")).toBe("#070B14");
    expect(readableOn("not a color")).toBe("#FFFFFF");
  });

  it("adds an alpha channel", () => {
    expect(withAlpha("#00D1FF", 0.2)).toBe("#00D1FF33");
    expect(withAlpha("#00d1ff", 1)).toBe("#00d1ffff");
    expect(withAlpha("bad", 0.5)).toBe("#8892A680");
  });
});
