/**
 * The match store: SQLite through better-sqlite3, file at
 * $DATA_DIR/arena.db. One row per finished match, its drawing PNGs in a
 * separate table so the match queries stay small.
 *
 * Everything is scoped by event name. A new EVENT_NAME starts a fresh
 * leaderboard and gallery without deleting older data.
 */

import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { JudgeResult, MatchRecord, PromptKind, Side, StoredMatchSource, Telemetry } from "@/shared/protocol";
import { computeRatings, type EloGame } from "../elo";
import { migrate } from "./migrations";

export interface GalleryRow {
  matchId: string;
  createdAt: number;
  prompt: string;
  winner: Side;
  winnerModelId: string;
}

/**
 * A replay match the crowd voted on: the recording it played (a seeded
 * match) and its own result. Shown as that recording with this result.
 */
export interface ReplayPlay {
  /** The arena's match id. */
  id: string;
  createdAt: number;
  eventName: string;
  /** The stored (seeded) match the replay played. */
  recordingId: string;
  votes: { a: number; b: number; voters: number };
  winner: Side;
  decidedBy: "crowd" | "judge";
}

/** A match a page can show: a stored match, or a replay play merged with its recording. */
export interface Shareable {
  record: MatchRecord;
  /** The stored match whose drawing PNGs it uses. */
  imagesFrom: string;
  play: boolean;
}

export interface ModelStanding {
  modelId: string;
  rating: number;
  wins: number;
  losses: number;
  /** Matches that counted for the rating. */
  games: number;
  /** Every match the model appeared in this event, unrated ones included. */
  matches: number;
  avgTtftMs: number | null;
  avgTokensPerSec: number | null;
}

interface MatchRow {
  id: string;
  created_at: number;
  event_name: string;
  source: string;
  prompt: string;
  prompt_kind: string;
  attract: number;
  model_a: string;
  model_b: string;
  svg_a: string;
  svg_b: string;
  dnf_a: number;
  dnf_b: number;
  guess_a: string | null;
  confidence_a: number | null;
  similarity_a: number | null;
  match_a: number | null;
  guess_b: string | null;
  confidence_b: number | null;
  similarity_b: number | null;
  match_b: number | null;
  votes_a: number;
  votes_b: number;
  voters: number;
  judge_winner: string;
  winner: string;
  decided_by: string;
  telemetry_a: string;
  telemetry_b: string;
}

type StandingRow = Pick<MatchRow, "model_a" | "model_b" | "winner" | "dnf_a" | "dnf_b" | "telemetry_a" | "telemetry_b">;

function judgeColumns(judge: JudgeResult | null) {
  return judge
    ? { guess: judge.guess, confidence: judge.confidence, similarity: judge.similarity, match: judge.match ? 1 : 0 }
    : { guess: null, confidence: null, similarity: null, match: null };
}

function judgeFromRow(guess: string | null, confidence: number | null, similarity: number | null, match: number | null): JudgeResult | null {
  if (guess === null || confidence === null || similarity === null || match === null) return null;
  return { guess, confidence, similarity, match: match === 1 };
}

/**
 * Telemetry as stored, read without trusting it. A row that is not JSON,
 * or holds the wrong types, reads as empty telemetry: one damaged row must
 * not stop the leaderboard for the whole event.
 */
function parseTelemetry(json: string): Telemetry {
  let value: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed as Record<string, unknown>;
  } catch {
    // Empty telemetry below.
  }
  const number = (field: string): number | null => {
    const found = value[field];
    return typeof found === "number" && Number.isFinite(found) && found >= 0 ? found : null;
  };
  return {
    ttftMs: number("ttftMs"),
    firstStrokeMs: number("firstStrokeMs"),
    elapsedMs: number("elapsedMs") ?? 0,
    tokens: number("tokens") ?? 0,
    tokensPerSec: number("tokensPerSec") ?? 0,
  };
}

/** Tokens per second above this are not a speed any model has. They stay out of the average. */
const MAX_TOKENS_PER_SEC = 100_000;

function recordFromRow(row: MatchRow): MatchRecord {
  return {
    id: row.id,
    createdAt: row.created_at,
    eventName: row.event_name,
    source: row.source as StoredMatchSource,
    prompt: row.prompt,
    promptKind: row.prompt_kind as PromptKind,
    attract: row.attract === 1,
    a: {
      modelId: row.model_a,
      svg: row.svg_a,
      dnf: row.dnf_a === 1,
      judge: judgeFromRow(row.guess_a, row.confidence_a, row.similarity_a, row.match_a),
      telemetry: parseTelemetry(row.telemetry_a),
    },
    b: {
      modelId: row.model_b,
      svg: row.svg_b,
      dnf: row.dnf_b === 1,
      judge: judgeFromRow(row.guess_b, row.confidence_b, row.similarity_b, row.match_b),
      telemetry: parseTelemetry(row.telemetry_b),
    },
    votes: { a: row.votes_a, b: row.votes_b, voters: row.voters },
    judgeWinner: row.judge_winner as Side,
    winner: row.winner as Side,
    decidedBy: row.decided_by as "crowd" | "judge",
  };
}

class Mean {
  private sum = 0;
  private count = 0;
  add(value: number): void {
    this.sum += value;
    this.count++;
  }
  get value(): number | null {
    return this.count === 0 ? null : this.sum / this.count;
  }
}

export class ArenaStore {
  private readonly statements;

  constructor(readonly db: Database.Database) {
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    migrate(db);
    this.statements = {
      insertMatch: db.prepare(`
        INSERT INTO matches (
          id, created_at, event_name, source, prompt, prompt_kind, attract,
          model_a, model_b, svg_a, svg_b, dnf_a, dnf_b,
          guess_a, confidence_a, similarity_a, match_a,
          guess_b, confidence_b, similarity_b, match_b,
          votes_a, votes_b, voters, judge_winner, winner, decided_by,
          telemetry_a, telemetry_b
        ) VALUES (
          @id, @created_at, @event_name, @source, @prompt, @prompt_kind, @attract,
          @model_a, @model_b, @svg_a, @svg_b, @dnf_a, @dnf_b,
          @guess_a, @confidence_a, @similarity_a, @match_a,
          @guess_b, @confidence_b, @similarity_b, @match_b,
          @votes_a, @votes_b, @voters, @judge_winner, @winner, @decided_by,
          @telemetry_a, @telemetry_b
        )`),
      putImage: db.prepare(`INSERT OR REPLACE INTO images (match_id, kind, png) VALUES (?, ?, ?)`),
      getImage: db.prepare(`SELECT png FROM images WHERE match_id = ? AND kind = ?`),
      getMatch: db.prepare(`SELECT * FROM matches WHERE id = ?`),
      hasMatch: db.prepare(`SELECT 1 FROM matches WHERE id = ?`),
      recent: db.prepare(`SELECT * FROM matches WHERE event_name = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`),
      gallery: db.prepare(`
        SELECT id, created_at, prompt, winner, CASE winner WHEN 'a' THEN model_a ELSE model_b END AS winner_model
        FROM matches
        WHERE event_name = ? AND NOT (dnf_a = 1 AND dnf_b = 1)
          -- Only winners with a drawing to show. One whose PNG could not be rendered would be an empty frame in the film strip.
          AND EXISTS (SELECT 1 FROM images WHERE images.match_id = matches.id AND images.kind = matches.winner)
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?`),
      standings: db.prepare(`
        SELECT model_a, model_b, winner, dnf_a, dnf_b, telemetry_a, telemetry_b
        FROM matches WHERE event_name = ? ORDER BY created_at, rowid`),
      count: db.prepare(`SELECT COUNT(*) AS n FROM matches`),
      countEvent: db.prepare(`SELECT COUNT(*) AS n FROM matches WHERE event_name = ?`),
      insertPlay: db.prepare(`
        INSERT INTO replay_plays (id, created_at, event_name, recording_id, votes_a, votes_b, voters, winner, decided_by)
        VALUES (@id, @created_at, @event_name, @recording_id, @votes_a, @votes_b, @voters, @winner, @decided_by)`),
      getPlay: db.prepare(`SELECT * FROM replay_plays WHERE id = ?`),
    };
  }

  /** Opens or creates the database file, its folder included, and brings the schema up to date. */
  static open(file: string): ArenaStore {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    try {
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = NORMAL");
      return new ArenaStore(db);
    } catch (error) {
      // A file that opens and then is refused (not a database, from a newer version, read-only)
      // must not leave its handle open: the caller may well try again.
      db.close();
      throw error;
    }
  }

  /** A throwaway in-memory store, for tests. */
  static memory(): ArenaStore {
    return new ArenaStore(new Database(":memory:"));
  }

  /** Stores a finished match and its PNGs in one transaction: all of it or none of it. */
  insertMatch(match: MatchRecord, images: Partial<Record<Side, Buffer>> = {}): void {
    this.db.transaction(() => this.writeMatch(match, images))();
  }

  /**
   * Stores several matches in one transaction: all of them or none. A match
   * whose id is already stored is skipped. Returns how many were stored.
   */
  insertMatches(entries: ReadonlyArray<{ match: MatchRecord; images: Partial<Record<Side, Buffer>> }>): number {
    return this.db.transaction(() => {
      let stored = 0;
      for (const { match, images } of entries) {
        if (this.hasMatch(match.id)) continue;
        this.writeMatch(match, images);
        stored += 1;
      }
      return stored;
    })();
  }

  private writeMatch(match: MatchRecord, images: Partial<Record<Side, Buffer>>): void {
    const a = judgeColumns(match.a.judge);
    const b = judgeColumns(match.b.judge);
    {
      this.statements.insertMatch.run({
        id: match.id,
        // The column is a strict INTEGER. A clock that lands between milliseconds must not cost the match.
        created_at: Math.round(match.createdAt),
        event_name: match.eventName,
        source: match.source,
        prompt: match.prompt,
        prompt_kind: match.promptKind,
        attract: match.attract ? 1 : 0,
        model_a: match.a.modelId,
        model_b: match.b.modelId,
        svg_a: match.a.svg,
        svg_b: match.b.svg,
        dnf_a: match.a.dnf ? 1 : 0,
        dnf_b: match.b.dnf ? 1 : 0,
        guess_a: a.guess,
        confidence_a: a.confidence,
        similarity_a: a.similarity,
        match_a: a.match,
        guess_b: b.guess,
        confidence_b: b.confidence,
        similarity_b: b.similarity,
        match_b: b.match,
        votes_a: match.votes.a,
        votes_b: match.votes.b,
        voters: match.votes.voters,
        judge_winner: match.judgeWinner,
        winner: match.winner,
        decided_by: match.decidedBy,
        telemetry_a: JSON.stringify(match.a.telemetry),
        telemetry_b: JSON.stringify(match.b.telemetry),
      });
      for (const [kind, png] of Object.entries(images) as Array<[Side, Buffer | undefined]>) {
        if (png) this.statements.putImage.run(match.id, kind, png);
      }
    }
  }

  getImage(matchId: string, kind: Side): Buffer | null {
    const row = this.statements.getImage.get(matchId, kind) as { png: Buffer } | undefined;
    return row?.png ?? null;
  }

  getMatch(id: string): MatchRecord | null {
    const row = this.statements.getMatch.get(id) as MatchRow | undefined;
    return row ? recordFromRow(row) : null;
  }

  hasMatch(id: string): boolean {
    return this.statements.hasMatch.get(id) !== undefined;
  }

  /** The event's matches, newest first. */
  recentMatches(eventName: string, limit = 20): MatchRecord[] {
    return (this.statements.recent.all(eventName, limit) as MatchRow[]).map(recordFromRow);
  }

  /** Winning drawings for the film strip, newest first. Matches where neither side finished are left out. */
  gallery(eventName: string, limit = 12): GalleryRow[] {
    const rows = this.statements.gallery.all(eventName, limit) as Array<{
      id: string;
      created_at: number;
      prompt: string;
      winner: string;
      winner_model: string;
    }>;
    return rows.map((row) => ({
      matchId: row.id,
      createdAt: row.created_at,
      prompt: row.prompt,
      winner: row.winner as Side,
      winnerModelId: row.winner_model,
    }));
  }

  /**
   * Ratings and stats for the event, computed from its matches in order.
   * A match where neither side finished does not count for the rating.
   * `modelIds` always appear, at the initial rating if they have not played.
   */
  standings(eventName: string, modelIds: Iterable<string> = []): Map<string, ModelStanding> {
    const rows = this.statements.standings.all(eventName) as StandingRow[];
    const games: EloGame[] = [];
    const matches = new Map<string, number>();
    const ttft = new Map<string, Mean>();
    const tps = new Map<string, Mean>();
    const mean = (table: Map<string, Mean>, id: string) => {
      let entry = table.get(id);
      if (!entry) table.set(id, (entry = new Mean()));
      return entry;
    };

    for (const row of rows) {
      if (!(row.dnf_a === 1 && row.dnf_b === 1)) {
        games.push({ a: row.model_a, b: row.model_b, winner: row.winner as Side });
      }
      for (const [modelId, json] of [
        [row.model_a, row.telemetry_a],
        [row.model_b, row.telemetry_b],
      ] as const) {
        matches.set(modelId, (matches.get(modelId) ?? 0) + 1);
        const telemetry = parseTelemetry(json);
        if (telemetry.ttftMs !== null) mean(ttft, modelId).add(telemetry.ttftMs);
        if (telemetry.tokensPerSec > 0 && telemetry.tokensPerSec <= MAX_TOKENS_PER_SEC) mean(tps, modelId).add(telemetry.tokensPerSec);
      }
    }

    const ratings = computeRatings(games, modelIds);
    const out = new Map<string, ModelStanding>();
    for (const [modelId, standing] of ratings) {
      out.set(modelId, {
        modelId,
        rating: standing.rating,
        wins: standing.wins,
        losses: standing.losses,
        games: standing.games,
        matches: matches.get(modelId) ?? 0,
        avgTtftMs: ttft.get(modelId)?.value ?? null,
        avgTokensPerSec: tps.get(modelId)?.value ?? null,
      });
    }
    // A model whose only matches were unrated still shows its match count.
    for (const [modelId, count] of matches) {
      if (out.has(modelId)) continue;
      out.set(modelId, {
        modelId,
        ...computeRatings([], [modelId]).get(modelId)!,
        matches: count,
        avgTtftMs: ttft.get(modelId)?.value ?? null,
        avgTokensPerSec: tps.get(modelId)?.value ?? null,
      });
    }
    return out;
  }

  /** Keeps the result of a replay match the crowd voted on. */
  insertPlay(play: ReplayPlay): void {
    this.statements.insertPlay.run({
      id: play.id,
      created_at: Math.round(play.createdAt),
      event_name: play.eventName,
      recording_id: play.recordingId,
      votes_a: play.votes.a,
      votes_b: play.votes.b,
      voters: play.votes.voters,
      winner: play.winner,
      decided_by: play.decidedBy,
    });
  }

  getPlay(id: string): ReplayPlay | null {
    const row = this.statements.getPlay.get(id) as
      | {
          id: string;
          created_at: number;
          event_name: string;
          recording_id: string;
          votes_a: number;
          votes_b: number;
          voters: number;
          winner: string;
          decided_by: string;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      createdAt: row.created_at,
      eventName: row.event_name,
      recordingId: row.recording_id,
      votes: { a: row.votes_a, b: row.votes_b, voters: row.voters },
      winner: row.winner as Side,
      decidedBy: row.decided_by as "crowd" | "judge",
    };
  }

  /**
   * A match as GET /api/matches/<id> shows it: a stored match, or a replay
   * play shown as its recording with the play's own votes, winner, and time.
   */
  getShareable(id: string): Shareable | null {
    const record = this.getMatch(id);
    if (record) return { record, imagesFrom: id, play: false };
    const play = this.getPlay(id);
    const recording = play ? this.getMatch(play.recordingId) : null;
    if (!play || !recording) return null;
    return {
      record: { ...recording, id: play.id, createdAt: play.createdAt, votes: play.votes, winner: play.winner, decidedBy: play.decidedBy },
      imagesFrom: recording.id,
      play: true,
    };
  }

  /** A drawing PNG of a stored match or of a replay play's recording. */
  getDrawing(id: string, side: Side): Buffer | null {
    const own = this.getImage(id, side);
    if (own) return own;
    const play = this.getPlay(id);
    return play ? this.getImage(play.recordingId, side) : null;
  }

  /** Matches stored for one event, or for all events. */
  countMatches(eventName?: string): number {
    const row = (eventName === undefined ? this.statements.count.get() : this.statements.countEvent.get(eventName)) as { n: number };
    return row.n;
  }

  close(): void {
    this.db.close();
  }
}
