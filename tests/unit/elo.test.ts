import { describe, expect, it } from "vitest";
import { ELO } from "@config/arena";
import { computeRatings, expectedScore, updateElo } from "@/server/elo";

describe("expectedScore", () => {
  it("is one half between equals and sums to one", () => {
    expect(expectedScore(1500, 1500)).toBe(0.5);
    for (const [a, b] of [[1500, 1700], [1320, 1810], [2000, 1000]]) {
      expect(expectedScore(a, b) + expectedScore(b, a)).toBeCloseTo(1, 12);
    }
  });

  it("gives the standard odds for a 400 point gap", () => {
    expect(expectedScore(1500, 1900)).toBeCloseTo(1 / 11, 12);
  });
});

describe("updateElo", () => {
  it("moves equals by K/2", () => {
    expect(updateElo(1500, 1500, 1)).toEqual({ a: 1500 + ELO.k / 2, b: 1500 - ELO.k / 2 });
    expect(updateElo(1500, 1500, 0)).toEqual({ a: 1500 - ELO.k / 2, b: 1500 + ELO.k / 2 });
  });

  it("is zero-sum", () => {
    const next = updateElo(1612, 1433, 0);
    expect(next.a + next.b).toBeCloseTo(1612 + 1433, 9);
  });

  it("pays more for an upset than for the expected result", () => {
    const upset = updateElo(1400, 1600, 1).a - 1400;
    const expected = updateElo(1600, 1400, 1).a - 1600;
    expect(upset).toBeGreaterThan(expected);
    expect(upset + expected).toBeCloseTo(ELO.k, 9);
  });

  it("leaves equals unchanged on a draw", () => {
    expect(updateElo(1500, 1500, 0.5)).toEqual({ a: 1500, b: 1500 });
  });
});

describe("computeRatings", () => {
  it("lists every id asked for, at the initial rating with no games", () => {
    const table = computeRatings([], ["x", "y"]);
    expect([...table.keys()]).toEqual(["x", "y"]);
    expect(table.get("x")).toEqual({ rating: ELO.initial, wins: 0, losses: 0, games: 0 });
  });

  it("plays games in order and counts wins and losses", () => {
    const table = computeRatings([
      { a: "x", b: "y", winner: "a" },
      { a: "y", b: "z", winner: "b" },
      { a: "z", b: "x", winner: "a" },
    ]);
    expect(table.get("x")).toMatchObject({ wins: 1, losses: 1, games: 2 });
    expect(table.get("y")).toMatchObject({ wins: 0, losses: 2, games: 2 });
    expect(table.get("z")).toMatchObject({ wins: 2, losses: 0, games: 2 });
    const total = [...table.values()].reduce((sum, s) => sum + s.rating, 0);
    expect(total).toBeCloseTo(3 * ELO.initial, 9);
    expect(table.get("z")!.rating).toBeGreaterThan(table.get("x")!.rating);
    expect(table.get("x")!.rating).toBeGreaterThan(table.get("y")!.rating);
  });

  it("depends on order, like real Elo", () => {
    const one = computeRatings([{ a: "x", b: "y", winner: "a" }, { a: "x", b: "z", winner: "b" }]);
    const two = computeRatings([{ a: "x", b: "z", winner: "b" }, { a: "x", b: "y", winner: "a" }]);
    expect(one.get("x")!.rating).not.toBeCloseTo(two.get("x")!.rating, 6);
  });

  it("skips a game against itself", () => {
    expect(computeRatings([{ a: "x", b: "x", winner: "a" }], ["x"]).get("x")).toMatchObject({ rating: ELO.initial, games: 0 });
  });

  it("honors custom initial rating and K", () => {
    const table = computeRatings([{ a: "x", b: "y", winner: "a" }], [], { initial: 1000, k: 32 });
    expect(table.get("x")!.rating).toBe(1016);
  });
});
