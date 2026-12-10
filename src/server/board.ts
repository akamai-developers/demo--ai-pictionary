/**
 * Store rows to the shapes the screens show. Names, providers, and colors
 * come from config/models.ts, never from the database.
 */

import { ELO } from "@config/arena";
import { getModel, rankedModels, type AkamaiModel } from "@config/models";
import type { GalleryItem, LeaderboardRow, MatchRecord, MatchSideRecord, PublicMatch, PublicMatchSide, Side } from "@/shared/protocol";
import type { GalleryRow, ModelStanding } from "./store/store";

/** Where a stored drawing PNG is served. */
export function drawingUrl(matchId: string, side: Side): string {
  return `/api/matches/${encodeURIComponent(matchId)}/${side}.png`;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

/**
 * One row per ranked model, best rating first. Ties go to more wins, then
 * more games, then catalog order. Models missing from the standings start
 * at the initial rating. Ids no longer in the catalog are left out.
 */
export function leaderboardRows(
  standings: ReadonlyMap<string, ModelStanding>,
  models: readonly AkamaiModel[] = rankedModels(),
): LeaderboardRow[] {
  const rows = models.map((model, order) => {
    const standing = standings.get(model.id);
    return {
      order,
      row: {
        rank: 0,
        modelId: model.id,
        name: model.name,
        provider: model.provider,
        accentColor: model.accentColor,
        rating: round1(standing?.rating ?? ELO.initial),
        wins: standing?.wins ?? 0,
        losses: standing?.losses ?? 0,
        matches: standing?.matches ?? 0,
        avgTtftMs: standing?.avgTtftMs == null ? null : Math.round(standing.avgTtftMs),
        avgTokensPerSec: standing?.avgTokensPerSec == null ? null : round1(standing.avgTokensPerSec),
      } satisfies LeaderboardRow,
      games: standing?.games ?? 0,
    };
  });
  rows.sort((x, y) => y.row.rating - x.row.rating || y.row.wins - x.row.wins || y.games - x.games || x.order - y.order);
  return rows.map(({ row }, index) => ({ ...row, rank: index + 1 }));
}

export function galleryItems(rows: readonly GalleryRow[]): GalleryItem[] {
  return rows.map((row) => ({
    matchId: row.matchId,
    prompt: row.prompt,
    winner: row.winner,
    winnerModelId: row.winnerModelId,
    winnerName: getModel(row.winnerModelId)?.name ?? row.winnerModelId,
    imageUrl: drawingUrl(row.matchId, row.winner),
    createdAt: row.createdAt,
  }));
}

function publicSide(matchId: string, side: Side, record: MatchSideRecord): PublicMatchSide {
  const model = getModel(record.modelId);
  return {
    modelId: record.modelId,
    name: model?.name ?? record.modelId,
    provider: model?.provider ?? "",
    tier: model?.tier ?? "balanced",
    ...(model?.parameterSize ? { parameterSize: model.parameterSize } : {}),
    accentColor: model?.accentColor ?? "#8892A6",
    dnf: record.dnf,
    judge: record.judge,
    telemetry: record.telemetry,
    imageUrl: record.dnf ? null : drawingUrl(matchId, side),
  };
}

/**
 * A stored match as the API serves it: names and colors from the catalog,
 * drawings as PNG URLs. The clean SVG stays on the server. So does the
 * event name: a match can be fetched by id whatever event it is from, and
 * the name of last week's event is nobody's business at this one.
 */
export function publicMatch(record: MatchRecord): PublicMatch {
  return {
    id: record.id,
    createdAt: record.createdAt,
    source: record.source,
    prompt: record.prompt,
    promptKind: record.promptKind,
    attract: record.attract,
    a: publicSide(record.id, "a", record.a),
    b: publicSide(record.id, "b", record.b),
    votes: record.votes,
    judgeWinner: record.judgeWinner,
    winner: record.winner,
    decidedBy: record.decidedBy,
  };
}
