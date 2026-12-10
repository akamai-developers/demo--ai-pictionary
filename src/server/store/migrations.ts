/**
 * Schema migrations, tracked with SQLite's `user_version`. Migration N moves
 * the database from version N to N + 1. Append new migrations; never edit
 * one that has shipped.
 */

import type Database from "better-sqlite3";

export const MIGRATIONS: readonly string[] = [
  // 1: matches and their drawing PNGs.
  `
  CREATE TABLE matches (
    id            TEXT PRIMARY KEY,
    created_at    INTEGER NOT NULL,
    event_name    TEXT NOT NULL,
    source        TEXT NOT NULL CHECK (source IN ('live', 'seed')),
    prompt        TEXT NOT NULL,
    prompt_kind   TEXT NOT NULL,
    attract       INTEGER NOT NULL DEFAULT 0,
    model_a       TEXT NOT NULL,
    model_b       TEXT NOT NULL,
    svg_a         TEXT NOT NULL,
    svg_b         TEXT NOT NULL,
    dnf_a         INTEGER NOT NULL DEFAULT 0,
    dnf_b         INTEGER NOT NULL DEFAULT 0,
    guess_a       TEXT,
    confidence_a  REAL,
    similarity_a  REAL,
    match_a       INTEGER,
    guess_b       TEXT,
    confidence_b  REAL,
    similarity_b  REAL,
    match_b       INTEGER,
    votes_a       INTEGER NOT NULL DEFAULT 0,
    votes_b       INTEGER NOT NULL DEFAULT 0,
    voters        INTEGER NOT NULL DEFAULT 0,
    judge_winner  TEXT NOT NULL CHECK (judge_winner IN ('a', 'b')),
    winner        TEXT NOT NULL CHECK (winner IN ('a', 'b')),
    decided_by    TEXT NOT NULL CHECK (decided_by IN ('crowd', 'judge')),
    telemetry_a   TEXT NOT NULL,
    telemetry_b   TEXT NOT NULL
  ) STRICT;

  CREATE INDEX matches_event_time ON matches (event_name, created_at);

  CREATE TABLE images (
    match_id  TEXT NOT NULL REFERENCES matches (id) ON DELETE CASCADE,
    kind      TEXT NOT NULL CHECK (kind IN ('a', 'b', 'card')),
    png       BLOB NOT NULL,
    PRIMARY KEY (match_id, kind)
  ) STRICT;
  `,
  // 2: the outcome of a replay match the crowd voted on. Replay matches are
  // not stored; this row only keeps who won and the votes, so the match page
  // and share card show what the crowd decided. Drawings, guesses, and
  // numbers come from the recording's stored copy.
  `
  CREATE TABLE replay_plays (
    id            TEXT PRIMARY KEY,
    created_at    INTEGER NOT NULL,
    event_name    TEXT NOT NULL,
    recording_id  TEXT NOT NULL REFERENCES matches (id) ON DELETE CASCADE,
    votes_a       INTEGER NOT NULL DEFAULT 0,
    votes_b       INTEGER NOT NULL DEFAULT 0,
    voters        INTEGER NOT NULL DEFAULT 0,
    winner        TEXT NOT NULL CHECK (winner IN ('a', 'b')),
    decided_by    TEXT NOT NULL CHECK (decided_by IN ('crowd', 'judge'))
  ) STRICT;
  `,
  // 3: regenerate cached share cards with the new booth name from each match's original drawings.
  `DELETE FROM images WHERE kind = 'card';`,
  // 4: share cards of replay plays. `images` belongs to `matches`, and a play is not one. Kept in
  // memory only, a card was drawn again on every request once more plays existed than the cache held.
  `
  CREATE TABLE play_cards (
    play_id TEXT PRIMARY KEY REFERENCES replay_plays (id) ON DELETE CASCADE,
    png     BLOB NOT NULL
  ) STRICT;
  `,
];

export function schemaVersion(db: Database.Database): number {
  return db.pragma("user_version", { simple: true }) as number;
}

/**
 * Applies every migration newer than the database, each in its own
 * transaction. Returns the number applied. Refuses a database from a newer
 * version of the app rather than guess at its schema.
 */
export function migrate(db: Database.Database, migrations: readonly string[] = MIGRATIONS): number {
  const current = schemaVersion(db);
  if (current > migrations.length) {
    throw new Error(
      `The database is at schema version ${current}, newer than this app knows (${migrations.length}). Use a newer build or a fresh DATA_DIR.`,
    );
  }
  for (let version = current; version < migrations.length; version++) {
    db.transaction(() => {
      db.exec(migrations[version]);
      db.pragma(`user_version = ${version + 1}`);
    })();
  }
  return migrations.length - current;
}
