import { describe, expect, it } from "vitest";
import { finalWinner, judgeWinner, type SideScore } from "@/server/winner";

const side = (over: Partial<SideScore>): SideScore => ({ dnf: false, similarity: 0.5, confidence: 50, elapsedMs: 10_000, ...over });

describe("judgeWinner", () => {
  it("picks the higher similarity", () => {
    expect(judgeWinner(side({ similarity: 0.9 }), side({ similarity: 0.4 }))).toBe("a");
    expect(judgeWinner(side({ similarity: 0.2 }), side({ similarity: 0.7 }))).toBe("b");
  });

  it("breaks a tie with judge confidence, then with the faster time", () => {
    expect(judgeWinner(side({ confidence: 60 }), side({ confidence: 95 }))).toBe("b");
    expect(judgeWinner(side({ elapsedMs: 12_000 }), side({ elapsedMs: 8_000 }))).toBe("b");
    expect(judgeWinner(side({ elapsedMs: 8_000 }), side({ elapsedMs: 12_000 }))).toBe("a");
  });

  it("treats scores that look the same on screen as a tie", () => {
    expect(judgeWinner(side({ similarity: 0.8001, confidence: 50 }), side({ similarity: 0.8004, confidence: 90 }))).toBe("b");
  });

  it("never picks a side that did not finish over one that did", () => {
    expect(judgeWinner(side({ dnf: true, similarity: null, confidence: null }), side({ similarity: 0.1 }))).toBe("b");
    expect(judgeWinner(side({ similarity: 0 }), side({ dnf: true, similarity: null }))).toBe("a");
  });

  it("still gives an answer when neither side finished", () => {
    expect(judgeWinner(side({ dnf: true, similarity: null, elapsedMs: 45_000 }), side({ dnf: true, similarity: null, elapsedMs: 9_000 }))).toBe("b");
  });
});

describe("finalWinner", () => {
  it("follows the crowd's majority", () => {
    expect(finalWinner("a", { a: 2, b: 5 })).toEqual({ winner: "b", decidedBy: "crowd" });
    expect(finalWinner("b", { a: 1, b: 0 })).toEqual({ winner: "a", decidedBy: "crowd" });
  });

  it("goes to the judge's pick on a tie or no votes", () => {
    expect(finalWinner("b", { a: 0, b: 0 })).toEqual({ winner: "b", decidedBy: "judge" });
    expect(finalWinner("a", { a: 3, b: 3 })).toEqual({ winner: "a", decidedBy: "judge" });
  });

  it("never lets a side that did not finish win, whatever the votes", () => {
    expect(finalWinner("b", { a: 9, b: 0 }, { a: true, b: false })).toEqual({ winner: "b", decidedBy: "judge" });
  });
});
