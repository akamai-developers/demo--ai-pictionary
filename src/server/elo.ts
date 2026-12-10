/**
 * Elo ratings. Every model starts at ELO.initial. Each rated match moves the
 * winner up and the loser down by the same amount, more for an upset.
 *
 * Ratings are not stored. They are recomputed from the match history of the
 * current event, in order, which keeps them correct if K or the history
 * ever changes. A booth day is a few hundred matches, so this takes well
 * under a millisecond.
 */

import { ELO } from "@config/arena";
import type { Side } from "@/shared/protocol";

/** The chance that a player rated `ratingA` beats one rated `ratingB`. */
export function expectedScore(ratingA: number, ratingB: number): number {
  return 1 / (1 + 10 ** ((ratingB - ratingA) / 400));
}

/**
 * Ratings after one game. `scoreA` is 1 when A wins, 0 when A loses, and
 * 0.5 for a draw. The change is zero-sum.
 */
export function updateElo(ratingA: number, ratingB: number, scoreA: number, k: number = ELO.k): { a: number; b: number } {
  const delta = k * (scoreA - expectedScore(ratingA, ratingB));
  return { a: ratingA + delta, b: ratingB - delta };
}

export interface EloGame {
  a: string;
  b: string;
  winner: Side;
}

export interface EloStanding {
  rating: number;
  wins: number;
  losses: number;
  /** Rated games played. */
  games: number;
}

/**
 * Plays `games` in order from the initial rating. Every id in `ids` gets a
 * standing even with no games, so a leaderboard always lists every model.
 */
export function computeRatings(
  games: Iterable<EloGame>,
  ids: Iterable<string> = [],
  options: { initial?: number; k?: number } = {},
): Map<string, EloStanding> {
  const initial = options.initial ?? ELO.initial;
  const k = options.k ?? ELO.k;
  const table = new Map<string, EloStanding>();
  const get = (id: string): EloStanding => {
    let standing = table.get(id);
    if (!standing) {
      standing = { rating: initial, wins: 0, losses: 0, games: 0 };
      table.set(id, standing);
    }
    return standing;
  };
  for (const id of ids) get(id);
  for (const game of games) {
    if (game.a === game.b) continue;
    const a = get(game.a);
    const b = get(game.b);
    const next = updateElo(a.rating, b.rating, game.winner === "a" ? 1 : 0, k);
    a.rating = next.a;
    b.rating = next.b;
    a.games++;
    b.games++;
    const [winner, loser] = game.winner === "a" ? [a, b] : [b, a];
    winner.wins++;
    loser.losses++;
  }
  return table;
}
