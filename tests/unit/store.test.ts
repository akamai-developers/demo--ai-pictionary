import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { ELO } from "@config/arena";
import { rankedModels } from "@config/models";
import { drawingUrl, galleryItems, leaderboardRows } from "@/server/board";
import { computeRatings } from "@/server/elo";
import { ArenaStore, databasePath } from "@/server/store";
import { MIGRATIONS, migrate, schemaVersion } from "@/server/store/migrations";
import type { MatchRecord, Side } from "@/shared/protocol";

const tempDirs: string[] = [];
const stores: ArenaStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    if (store.db.open) store.close();
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pictionary-store-"));
  tempDirs.push(dir);
  return dir;
}

function memory(): ArenaStore {
  const store = ArenaStore.memory();
  stores.push(store);
  return store;
}

let seq = 0;

function match(overrides: Partial<MatchRecord> & { winner?: Side; modelA?: string; modelB?: string } = {}): MatchRecord {
  seq++;
  const { modelA = "gpt-oss-120b", modelB = "kimi-k3", ...rest } = overrides;
  return {
    id: `m${seq}`,
    createdAt: 1_764_000_000_000 + seq * 60_000,
    eventName: "test-event",
    source: "live",
    prompt: "A pelican riding a bicycle",
    promptKind: "card",
    attract: false,
    a: {
      modelId: modelA,
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>',
      dnf: false,
      judge: { guess: "bird on a bike", confidence: 80, similarity: 0.82, match: true },
      telemetry: { ttftMs: 200, firstStrokeMs: 3000, elapsedMs: 6000, tokens: 1000, tokensPerSec: 160 },
    },
    b: {
      modelId: modelB,
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
      dnf: false,
      judge: { guess: "a red box", confidence: 40, similarity: 0.48, match: false },
      telemetry: { ttftMs: 900, firstStrokeMs: 9000, elapsedMs: 20000, tokens: 2400, tokensPerSec: 120 },
    },
    votes: { a: 3, b: 1, voters: 4 },
    judgeWinner: "a",
    winner: "a",
    decidedBy: "crowd",
    ...rest,
  };
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

describe("schema", () => {
  it("creates the folder and file, in WAL mode, at the latest version", () => {
    const file = databasePath(path.join(tempDir(), "nested", "data"));
    const store = ArenaStore.open(file);
    stores.push(store);
    expect(fs.existsSync(file)).toBe(true);
    expect(schemaVersion(store.db)).toBe(MIGRATIONS.length);
    expect(store.db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(store.db.pragma("foreign_keys", { simple: true })).toBe(1);
  });

  it("reopens an existing database without migrating again and keeps its data", () => {
    const file = databasePath(tempDir());
    const first = ArenaStore.open(file);
    first.insertMatch(match());
    first.close();
    const second = ArenaStore.open(file);
    stores.push(second);
    expect(second.countMatches()).toBe(1);
    expect(migrate(second.db)).toBe(0);
  });

  it("applies only the migrations a database is missing", () => {
    const db = new Database(":memory:");
    expect(migrate(db, ["CREATE TABLE one (x INTEGER)"])).toBe(1);
    db.prepare("INSERT INTO one VALUES (7)").run();
    expect(migrate(db, ["CREATE TABLE one (x INTEGER)", "ALTER TABLE one ADD COLUMN y INTEGER DEFAULT 9"])).toBe(1);
    expect(schemaVersion(db)).toBe(2);
    expect(db.prepare("SELECT x, y FROM one").get()).toEqual({ x: 7, y: 9 });
    db.close();
  });

  it("rolls back a failed migration and leaves the version alone", () => {
    const db = new Database(":memory:");
    expect(() => migrate(db, ["CREATE TABLE ok (x INTEGER)", "CREATE TABLE broken ("])).toThrow();
    expect(schemaVersion(db)).toBe(1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'broken'").get()).toBeUndefined();
    db.close();
  });

  it("refuses a file that is not a database, so the arena runs without storage instead", () => {
    const dir = tempDir();
    const file = databasePath(dir);
    fs.writeFileSync(file, "this is not an SQLite file ".repeat(200));
    expect(() => ArenaStore.open(file)).toThrow(/not a database/i);
    // The file is left as it was, for whoever wants to look at it.
    expect(fs.readFileSync(file, "utf8").startsWith("this is not")).toBe(true);
  });

  it("refuses a database from a newer version of the app", () => {
    const db = new Database(":memory:");
    db.pragma(`user_version = ${MIGRATIONS.length + 1}`);
    expect(() => new ArenaStore(db)).toThrow(/newer/);
    db.close();
  });

  it("leaves no file handle open when it refuses a file", () => {
    const dir = tempDir();
    const file = databasePath(dir);
    fs.writeFileSync(file, "this is not an SQLite file ".repeat(200));
    const open = () => fs.readdirSync("/proc/self/fd").filter((fd) => {
      try {
        return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(dir);
      } catch {
        return false;
      }
    }).length;
    if (!fs.existsSync("/proc/self/fd")) return;
    for (let i = 0; i < 50; i++) expect(() => ArenaStore.open(file)).toThrow();
    expect(open()).toBe(0);
  });
});

describe("rows that are not what the app wrote", () => {
  it("reads telemetry it cannot parse as empty, so one bad row does not stop the board", () => {
    const store = memory();
    const good = match({ winner: "a" });
    const bad = match({ winner: "b" });
    store.insertMatch(good);
    store.insertMatch(bad);
    const set = store.db.prepare("UPDATE matches SET telemetry_a = ?, telemetry_b = ? WHERE id = ?");
    for (const [a, b] of [
      ["not json", "null"],
      ['{"ttftMs":"abc","tokens":{"x":1},"tokensPerSec":-5,"elapsedMs":1e999}', "[1,2,3]"],
      ['{"__proto__":{"tokens":9}}', '"text"'],
    ]) {
      set.run(a, b, bad.id);
      expect(store.getMatch(bad.id)!.a.telemetry).toEqual({ ttftMs: null, firstStrokeMs: null, elapsedMs: 0, tokens: 0, tokensPerSec: 0 });
      expect(store.recentMatches("test-event")).toHaveLength(2);
      const standings = store.standings("test-event");
      expect(standings.get("gpt-oss-120b")).toMatchObject({ games: 2, matches: 2, avgTtftMs: 200 });
    }
  });

  it("keeps a token speed no model has out of the average", () => {
    const store = memory();
    const absurd = match({ winner: "a" });
    absurd.a.telemetry = { ...absurd.a.telemetry, tokens: 9e15, tokensPerSec: 7.5e15 };
    store.insertMatch(absurd);
    store.insertMatch(match({ winner: "a" }));
    expect(store.standings("test-event").get("gpt-oss-120b")!.avgTokensPerSec).toBe(160);
  });
});

describe("storing several matches at once", () => {
  it("stores all of them, skipping ids already there, or none", () => {
    const store = memory();
    const [one, two, three] = [match(), match(), match()];
    store.insertMatch(two);
    expect(store.insertMatches([one, two, three].map((m) => ({ match: m, images: { a: Buffer.from("png") } })))).toBe(2);
    expect(store.countMatches()).toBe(3);
    expect(store.getImage(one.id, "a")).not.toBeNull();
    // The image of the one that was there already is not touched.
    expect(store.getImage(two.id, "a")).toBeNull();

    const broken = { ...match(), winner: "c" as Side };
    expect(() => store.insertMatches([{ match: match(), images: {} }, { match: broken, images: {} }])).toThrow();
    expect(store.countMatches()).toBe(3);
  });
});

describe("replay plays", () => {
  const play = (recordingId: string, overrides: Partial<import("@/server/store").ReplayPlay> = {}) => ({
    id: "mplay1",
    createdAt: 1_764_000_900_000,
    eventName: "test-event",
    recordingId,
    votes: { a: 1, b: 4, voters: 5 },
    winner: "b" as Side,
    decidedBy: "crowd" as const,
    ...overrides,
  });

  it("keep a replay match's own result and show it as its recording with that result", () => {
    const store = memory();
    const recording = match({ source: "seed", votes: { a: 0, b: 0, voters: 0 }, winner: "a", decidedBy: "judge" });
    store.insertMatch(recording, { a: PNG, b: Buffer.from([7]) });
    store.insertPlay(play(recording.id));
    expect(store.getPlay("mplay1")).toEqual(play(recording.id));

    const shown = store.getShareable("mplay1")!;
    expect(shown.play).toBe(true);
    expect(shown.imagesFrom).toBe(recording.id);
    expect(shown.record).toEqual({
      ...recording,
      id: "mplay1",
      createdAt: 1_764_000_900_000,
      votes: { a: 1, b: 4, voters: 5 },
      winner: "b",
      decidedBy: "crowd",
    });
    // Drawings come from the recording.
    expect(store.getDrawing("mplay1", "a")).toEqual(PNG);
    expect(store.getDrawing("mplay1", "b")).toEqual(Buffer.from([7]));
    // Plays are not matches: the board, the gallery, and the counts never see them.
    expect(store.countMatches("test-event")).toBe(1);
    expect(store.recentMatches("test-event").map((m) => m.id)).toEqual([recording.id]);
  });

  it("serves a stored match as itself", () => {
    const store = memory();
    const record = match();
    store.insertMatch(record, { a: PNG });
    expect(store.getShareable(record.id)).toEqual({ record, imagesFrom: record.id, play: false });
    expect(store.getDrawing(record.id, "a")).toEqual(PNG);
    expect(store.getShareable("missing")).toBeNull();
    expect(store.getDrawing("missing", "a")).toBeNull();
  });

  it("refuses a play of a recording that is not stored, and goes when its recording goes", () => {
    const store = memory();
    expect(() => store.insertPlay(play("nope"))).toThrow(/FOREIGN KEY/);
    const recording = match({ source: "seed" });
    store.insertMatch(recording);
    store.insertPlay(play(recording.id));
    store.db.prepare("DELETE FROM matches WHERE id = ?").run(recording.id);
    expect(store.getPlay("mplay1")).toBeNull();
  });
});

describe("matches", () => {
  it("round-trips every field", () => {
    const store = memory();
    const record = match({ attract: true, promptKind: "remix", source: "seed" });
    record.b.judge = null;
    record.b.dnf = true;
    record.b.svg = "";
    record.b.telemetry = { ttftMs: null, firstStrokeMs: null, elapsedMs: 45000, tokens: 1500, tokensPerSec: 33.3 };
    store.insertMatch(record);
    expect(store.getMatch(record.id)).toEqual(record);
    expect(store.getMatch("missing")).toBeNull();
  });

  it("stores a match whose time falls between two milliseconds, rounded (the soak found matches dropped)", () => {
    const store = memory();
    const record = match({ id: "mfraction01", createdAt: 1_764_000_000_000.4 });
    store.insertMatch(record);
    expect(store.getMatch(record.id)?.createdAt).toBe(1_764_000_000_000);
  });

  it("refuses a duplicate id", () => {
    const store = memory();
    const record = match();
    store.insertMatch(record);
    expect(() => store.insertMatch(record)).toThrow(/UNIQUE/);
  });

  it("stores PNGs with the match", () => {
    const store = memory();
    const record = match();
    store.insertMatch(record, { a: PNG, b: Buffer.from([9, 9]) });
    expect(store.getImage(record.id, "a")).toEqual(PNG);
    expect(store.getImage(record.id, "b")).toEqual(Buffer.from([9, 9]));
  });

  it("writes nothing when part of the insert fails", () => {
    const store = memory();
    const record = match();
    expect(() => store.insertMatch(record, { a: PNG, bogus: PNG } as never)).toThrow(/CHECK/);
    expect(store.getMatch(record.id)).toBeNull();
    expect(store.getImage(record.id, "a")).toBeNull();
  });

  it("lists recent matches newest first, per event", () => {
    const store = memory();
    const [one, two, three] = [match(), match(), match({ eventName: "other" })];
    for (const record of [one, two, three]) store.insertMatch(record);
    expect(store.recentMatches("test-event").map((m) => m.id)).toEqual([two.id, one.id]);
    expect(store.recentMatches("test-event", 1).map((m) => m.id)).toEqual([two.id]);
    expect(store.countMatches("test-event")).toBe(2);
    expect(store.countMatches("other")).toBe(1);
    expect(store.countMatches()).toBe(3);
  });
});

describe("gallery", () => {
  it("shows winners newest first, per event, without double DNFs", () => {
    const store = memory();
    const first = match({ winner: "a" });
    const second = match({ winner: "b", modelB: "glm-5.3" });
    const doubleDnf = match();
    doubleDnf.a.dnf = true;
    doubleDnf.b.dnf = true;
    const elsewhere = match({ eventName: "other" });
    // A winner whose drawing could not be rendered: stored, and never a frame in the film strip.
    const noPicture = match({ winner: "a" });
    for (const record of [first, second, doubleDnf, elsewhere]) store.insertMatch(record, { a: PNG, b: PNG });
    store.insertMatch(noPicture, { b: PNG });

    const rows = store.gallery("test-event");
    expect(rows.map((row) => row.matchId)).toEqual([second.id, first.id]);
    expect(rows[0]).toEqual({
      matchId: second.id,
      createdAt: second.createdAt,
      prompt: second.prompt,
      winner: "b",
      winnerModelId: "glm-5.3",
    });
    expect(store.gallery("test-event", 1)).toHaveLength(1);

    const [item] = galleryItems(rows);
    expect(item.winnerName).toBe("GLM-5.3");
    expect(item.imageUrl).toBe(drawingUrl(second.id, "b"));
    expect(item.imageUrl).toBe(`/api/matches/${second.id}/b.png`);
  });
});

describe("standings and leaderboard", () => {
  const ids = rankedModels().map((model) => model.id);

  it("starts every ranked model at the initial rating", () => {
    const rows = leaderboardRows(memory().standings("empty", ids));
    expect(rows).toHaveLength(11);
    expect(rows.map((row) => row.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(rows.every((row) => row.rating === ELO.initial && row.matches === 0)).toBe(true);
    expect(rows.every((row) => row.avgTtftMs === null && row.avgTokensPerSec === null)).toBe(true);
    // Ties keep catalog order.
    expect(rows.map((row) => row.modelId)).toEqual(ids);
  });

  it("matches a straight Elo replay of the event, in time order", () => {
    const store = memory();
    const games = [
      match({ modelA: "gpt-oss-120b", modelB: "kimi-k3", winner: "a" }),
      match({ modelA: "kimi-k3", modelB: "glm-5.3", winner: "b" }),
      match({ modelA: "glm-5.3", modelB: "gpt-oss-120b", winner: "a" }),
      match({ modelA: "qwen3-5-9b", modelB: "kimi-k3", winner: "b" }),
    ];
    // Insert out of order: standings must sort by time.
    for (const record of [games[2], games[0], games[3], games[1]]) store.insertMatch(record);
    const expected = computeRatings(
      games.map((g) => ({ a: g.a.modelId, b: g.b.modelId, winner: g.winner })),
      ids,
    );
    const standings = store.standings("test-event", ids);
    for (const id of ids) {
      expect(standings.get(id)?.rating, id).toBeCloseTo(expected.get(id)!.rating, 9);
      expect(standings.get(id)?.wins, id).toBe(expected.get(id)!.wins);
    }
    const rows = leaderboardRows(standings);
    expect(rows[0].modelId).toBe("glm-5.3");
    expect(rows[0]).toMatchObject({ rank: 1, wins: 2, losses: 0, matches: 2, name: "GLM-5.3", provider: "Z.ai" });
    expect(rows.find((row) => row.modelId === "kimi-k3")).toMatchObject({ wins: 1, losses: 2, matches: 3 });
  });

  it("does not rate a match neither side finished, but counts it", () => {
    const store = memory();
    const record = match();
    record.a.dnf = true;
    record.b.dnf = true;
    store.insertMatch(record);
    const standings = store.standings("test-event", ids);
    expect(standings.get("gpt-oss-120b")).toMatchObject({ rating: ELO.initial, wins: 0, losses: 0, games: 0, matches: 1 });
  });

  it("rates a match one side did not finish", () => {
    const store = memory();
    const record = match({ winner: "a" });
    record.b.dnf = true;
    store.insertMatch(record);
    expect(store.standings("test-event").get("kimi-k3")).toMatchObject({ losses: 1, games: 1 });
  });

  it("keeps events apart", () => {
    const store = memory();
    store.insertMatch(match({ eventName: "kubecon", winner: "a" }));
    store.insertMatch(match({ eventName: "reinvent", winner: "b" }));
    expect(store.standings("kubecon").get("gpt-oss-120b")).toMatchObject({ wins: 1, losses: 0 });
    expect(store.standings("reinvent").get("gpt-oss-120b")).toMatchObject({ wins: 0, losses: 1 });
    expect(store.standings("new-event", ids).get("gpt-oss-120b")).toMatchObject({ rating: ELO.initial, matches: 0 });
  });

  it("averages TTFT and tokens per second over the event", () => {
    const store = memory();
    const first = match();
    const second = match();
    second.a.telemetry = { ...second.a.telemetry, ttftMs: 400, tokensPerSec: 140 };
    const third = match();
    third.a.telemetry = { ...third.a.telemetry, ttftMs: null, tokensPerSec: 0 };
    for (const record of [first, second, third]) store.insertMatch(record);
    const row = leaderboardRows(store.standings("test-event", ids)).find((r) => r.modelId === "gpt-oss-120b")!;
    expect(row.avgTtftMs).toBe(300);
    expect(row.avgTokensPerSec).toBe(150);
    expect(row.matches).toBe(3);
  });

  it("leaves out model ids that are no longer in the catalog", () => {
    const store = memory();
    store.insertMatch(match({ modelA: "retired-model", modelB: "kimi-k3", winner: "a" }));
    const rows = leaderboardRows(store.standings("test-event", ids));
    expect(rows).toHaveLength(11);
    expect(rows.some((row) => row.modelId === "retired-model")).toBe(false);
    expect(rows[rows.length - 1].modelId).toBe("kimi-k3");
  });
});
