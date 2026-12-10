import { afterEach, describe, expect, it } from "vitest";
import { DevClock, devScenesEnabled, runScene, shiftedBoard, withoutDrawing } from "@/server/arena/dev";
import type { LeaderboardRow, RevealCard } from "@/shared/protocol";
import { DRAWING, REPLAYS, makeArena, watch, type TestArena } from "../helpers/arena";
import { fakeClient } from "../helpers/fake-client";

describe("devScenesEnabled", () => {
  it("is on only with DEV_SCENES=1 outside production", () => {
    expect(devScenesEnabled({ NODE_ENV: "development", DEV_SCENES: "1" })).toBe(true);
    expect(devScenesEnabled({ NODE_ENV: "test", DEV_SCENES: "1" })).toBe(true);
    expect(devScenesEnabled({ NODE_ENV: "production", DEV_SCENES: "1" })).toBe(false);
    expect(devScenesEnabled({ NODE_ENV: "development" })).toBe(false);
    expect(devScenesEnabled({ NODE_ENV: "development", DEV_SCENES: "true" })).toBe(false);
  });
});

describe("DevClock", () => {
  it("runs on real time until paused, then only moves when advanced", async () => {
    const clock = new DevClock();
    const fired: string[] = [];
    clock.setTimeout(() => fired.push("soon"), 5);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fired).toEqual(["soon"]);

    clock.pause();
    const frozen = clock.now();
    clock.setTimeout(() => fired.push("later"), 100);
    clock.setTimeout(() => fired.push("first"), 40);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(clock.now()).toBe(frozen);
    expect(fired).toEqual(["soon"]);

    await clock.advance(50);
    expect(fired).toEqual(["soon", "first"]);
    expect(clock.now()).toBe(frozen + 50);
    await clock.advance(50);
    expect(fired).toEqual(["soon", "first", "later"]);
    expect(clock.pending).toBe(0);
  });

  it("keeps a waiting timer's remaining time across a pause", async () => {
    const clock = new DevClock();
    const fired: number[] = [];
    clock.setTimeout(() => fired.push(clock.now()), 60);
    clock.pause();
    const start = clock.now();
    await new Promise((resolve) => setTimeout(resolve, 100));
    clock.resume();
    expect(clock.now()).toBeGreaterThanOrEqual(start);
    expect(clock.now()).toBeLessThan(start + 20);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fired).toHaveLength(1);
    expect(fired[0] - start).toBeGreaterThanOrEqual(55);
  });

  it("refuses to advance while running and clears timers", async () => {
    const clock = new DevClock();
    await expect(clock.advance(10)).rejects.toThrow(/Pause/);
    const handle = clock.setTimeout(() => undefined, 10);
    clock.clearTimeout(handle);
    expect(clock.pending).toBe(0);
  });
});

describe("withoutDrawing", () => {
  it("makes a side that reasons and never draws", () => {
    const broken = withoutDrawing(REPLAYS[0], "b");
    expect(broken.sides.a).toBe(REPLAYS[0].sides.a);
    expect(broken.sides.b.deltas.every(([, kind]) => kind === "r")).toBe(true);
    expect(broken.sides.b.deltas.length).toBeGreaterThan(20);
    expect(broken.sides.b.judge).toBeNull();
  });
});

describe("shiftedBoard", () => {
  const row = (modelId: string, rank: number, rating: number, wins = 0, losses = 0): LeaderboardRow => ({
    rank,
    modelId,
    name: modelId,
    provider: "P",
    accentColor: "#123456",
    rating,
    wins,
    losses,
    matches: wins + losses,
    avgTtftMs: null,
    avgTokensPerSec: null,
  });
  const card = (modelId: string): RevealCard => ({
    modelId,
    name: modelId,
    provider: "P",
    tier: "fast",
    accentColor: "#123456",
    telemetry: { ttftMs: 1, firstStrokeMs: 2, elapsedMs: 3, tokens: 4, tokensPerSec: 5 },
    dnf: false,
  });

  it("rates the match like a live result and re-ranks, ties keeping their order", () => {
    const rows = [row("top", 1, 1520), row("mid", 2, 1505), row("low", 3, 1500), row("tie", 4, 1500)];
    const next = shiftedBoard(rows, { a: card("low"), b: card("top"), winner: "a", decidedBy: "crowd", shareId: null });
    expect(next.map((r) => r.modelId)).toEqual(["low", "top", "mid", "tie"]);
    expect(next.map((r) => r.rank)).toEqual([1, 2, 3, 4]);
    const low = next.find((r) => r.modelId === "low")!;
    const top = next.find((r) => r.modelId === "top")!;
    // An upset moves more than K/2. Zero-sum.
    expect(low.rating - 1500).toBeGreaterThan(12);
    expect(low.rating - 1500 + (top.rating - 1520)).toBeCloseTo(0, 0);
    expect(low).toMatchObject({ wins: 1, losses: 0, matches: 1 });
    expect(top).toMatchObject({ wins: 0, losses: 1, matches: 1 });
  });

  it("leaves the board alone when a model is not on it", () => {
    const rows = [row("x", 1, 1500)];
    expect(shiftedBoard(rows, { a: card("x"), b: card("gone"), winner: "a", decidedBy: "judge", shareId: null })).toEqual(rows);
  });
});

describe("runScene", () => {
  let test: TestArena | null = null;
  afterEach(() => {
    test?.arena.stop();
    test = null;
  });

  async function arenaOnDevClock() {
    const clock = new DevClock();
    clock.pause();
    test = await makeArena({ clock: clock as never });
    return { clock, arena: test.arena };
  }

  it("freezes a recording atMs into the draw, with both sides drawing", async () => {
    const { clock, arena } = await arenaOnDevClock();
    const replay = REPLAYS.find((r) => r.id === "astronaut-dog")!;
    const watcher = watch(arena);
    const result = await runScene(arena, clock, { action: "freeze", replayId: replay.id, phase: "draw", atMs: 6_000 });
    expect(result).toMatchObject({ ok: true, phase: "draw", paused: true });
    const match = arena.snapshot().match!;
    expect(match.prompt).toBe(replay.prompt);
    expect(match.attract).toBe(false);
    expect(match.sides.a.ops.length).toBeGreaterThan(3);
    expect(match.sides.b.ops.length).toBeGreaterThan(3);
    expect(match.sides.a.status).toBe("drawing");

    // Frozen: real time passes, nothing moves.
    const ops = match.sides.a.ops.length;
    const events = watcher.events.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(arena.snapshot().match!.sides.a.ops.length).toBe(ops);
    expect(watcher.events.length).toBe(events);
  });

  it("freezes in a later phase, and pick opens the picker", async () => {
    const { clock, arena } = await arenaOnDevClock();
    const judge = await runScene(arena, clock, { action: "freeze", replayId: "fox-headphones", phase: "judge", atMs: 1_500 });
    expect(judge).toMatchObject({ ok: true, phase: "judge" });
    expect(arena.snapshot().match!.sides.a.judge).not.toBeNull();

    const reveal = await runScene(arena, clock, { action: "freeze", replayId: "fox-headphones", phase: "reveal" });
    expect(reveal).toMatchObject({ ok: true, phase: "reveal" });
    expect(arena.snapshot().match!.reveal).not.toBeNull();

    const pick = await runScene(arena, clock, { action: "pick" });
    expect(pick).toMatchObject({ ok: true, phase: "pick", matchId: null, paused: true });
  });

  it("shows a did-not-finish side, and the vote is skipped", async () => {
    const { clock, arena } = await arenaOnDevClock();
    const draw = await runScene(arena, clock, { action: "freeze", replayId: "fox-headphones", phase: "draw", atMs: 2_000, dnf: "b" });
    expect(draw).toMatchObject({ ok: true, phase: "draw" });
    expect(arena.snapshot().match!.sides.b.status).toBe("thinking");
    expect(arena.snapshot().match!.sides.b.reasoning.length).toBeGreaterThan(20);

    const vote = await runScene(arena, clock, { action: "freeze", replayId: "fox-headphones", phase: "vote", dnf: "b" });
    expect(vote.ok && vote.phase).toBe("reveal");
    expect(arena.snapshot().match!.sides.b.status).toBe("dnf");
  });

  it("casts a scene's votes without ending the vote, and lets the crowd decide", async () => {
    const { clock, arena } = await arenaOnDevClock();
    const vote = await runScene(arena, clock, { action: "freeze", replayId: "giraffe-balloon", phase: "vote", atMs: 1_000, votes: { a: 1, b: 3 } });
    expect(vote).toMatchObject({ ok: true, phase: "vote" });
    expect(arena.snapshot().match!.votes).toEqual({ a: 1, b: 3, voters: 4 });

    const reveal = await runScene(arena, clock, { action: "freeze", replayId: "giraffe-balloon", phase: "reveal", votes: { a: 0, b: 2 } });
    expect(reveal).toMatchObject({ ok: true, phase: "reveal" });
    expect(arena.snapshot().match!.reveal).toMatchObject({ winner: "b", decidedBy: "crowd" });
  });

  it("the booth's own tap still ends the vote in a frozen scene", async () => {
    const { clock, arena } = await arenaOnDevClock();
    const vote = await runScene(arena, clock, { action: "freeze", replayId: "lighthouse-storm", phase: "vote", atMs: 2_000, votes: { a: 2, b: 1 } });
    expect(vote).toMatchObject({ ok: true, phase: "vote" });
    expect(arena.command({ type: "vote", deviceId: "booth-device-1", matchId: vote.ok ? vote.matchId! : "", side: "a" })).toMatchObject({ ok: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(arena.phase).toBe("reveal");
    expect(arena.snapshot().match!.votes).toEqual({ a: 3, b: 1, voters: 4 });
  });

  it("shifts the leaderboard at the reveal without storing it, and puts it back", async () => {
    const { clock, arena } = await arenaOnDevClock();
    const real = arena.snapshot().leaderboard;
    const watcher = watch(arena);
    const reveal = await runScene(arena, clock, { action: "freeze", replayId: "giraffe-balloon", phase: "reveal", votes: { a: 0, b: 2 }, board: "shift" });
    expect(reveal).toMatchObject({ ok: true, phase: "reveal" });
    const shifted = arena.snapshot().leaderboard;
    expect(shifted).not.toEqual(real);
    const winnerId = arena.snapshot().match!.reveal!.b.modelId;
    const before = real.find((r) => r.modelId === winnerId)!;
    const after = shifted.find((r) => r.modelId === winnerId)!;
    expect(after.rating).toBeGreaterThan(before.rating);
    expect(after.rank).toBeLessThan(before.rank);
    expect(watcher.of("leaderboard")).toHaveLength(1);

    await runScene(arena, clock, { action: "pick" });
    expect(arena.snapshot().leaderboard).toEqual(real);
  });

  it("plays an attract match, and refuses an unknown recording", async () => {
    const { clock, arena } = await arenaOnDevClock();
    const frozen = await runScene(arena, clock, { action: "freeze", replayId: "whale-city", phase: "draw", atMs: 1_000, attract: true });
    expect(frozen.ok).toBe(true);
    expect(arena.snapshot().match!.attract).toBe(true);
    expect(await runScene(arena, clock, { action: "freeze", replayId: "nope", phase: "draw" })).toMatchObject({ ok: false });
  });

  it("never steps past the asked phase, however long atMs is", async () => {
    const { clock, arena } = await arenaOnDevClock();
    const watcher = watch(arena);
    // The gallery lasts 4 s. One 120 s jump would run on through the picker and into attract matches.
    const scene = await runScene(arena, clock, { action: "freeze", replayId: "fox-headphones", phase: "gallery", atMs: 120_000 });
    expect(scene).toMatchObject({ ok: true, phase: "pick", paused: true });
    expect(watcher.of("match.start")).toHaveLength(1);
  });

  it("makes no API call from a scene in live mode, and refuses a queue there", async () => {
    const clock = new DevClock();
    clock.pause();
    const fake = fakeClient({ draw: () => ({ content: DRAWING }) });
    test = await makeArena({ clock: clock as never, client: fake.client, mode: "live", modeReason: null });
    const { arena } = test;
    watch(arena);

    const queued = await runScene(arena, clock, { action: "freeze", replayId: "fox-headphones", phase: "gallery", queue: ["pelican-bicycle"] });
    expect(queued).toMatchObject({ ok: false });
    expect(arena.snapshot().queue).toEqual([]);
    // A refused scene changes nothing, the mode included.
    expect(arena.devSetMode("replay")).toBe(true);
    const refused = await runScene(arena, clock, { action: "freeze", replayId: "fox-headphones", phase: "draw", queue: ["pelican-bicycle"], mode: "live" });
    expect(refused).toMatchObject({ ok: false });
    expect(arena.mode).toBe("replay");
    expect(arena.devSetMode("live")).toBe(true);

    const scene = await runScene(arena, clock, { action: "freeze", replayId: "fox-headphones", phase: "gallery", atMs: 120_000 });
    expect(scene).toMatchObject({ ok: true, mode: "live" });
    expect(fake.requests).toEqual([]);
  });

  it("refuses a queue behind an attract match, where the pick would replace it", async () => {
    const { clock, arena } = await arenaOnDevClock();
    const scene = await runScene(arena, clock, { action: "freeze", replayId: "whale-city", phase: "draw", attract: true, queue: ["pelican-bicycle"] });
    expect(scene).toMatchObject({ ok: false });
  });
});

describe("POST /api/dev/scene", () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  const post = (body: string, headers: Record<string, string> = { "content-type": "application/json" }) =>
    new Request("http://localhost:3000/api/dev/scene", { method: "POST", headers: { host: "localhost:3000", ...headers }, body });

  it("answers 404 with dev scenes off, before reading anything", async () => {
    delete process.env.DEV_SCENES;
    const { POST } = await import("@/app/api/dev/scene/route");
    expect((await POST(post('{"action":"pick"}'))).status).toBe(404);
  });

  it("answers 404 to a caller it cannot place on this machine", async () => {
    process.env.DEV_SCENES = "1";
    const { POST } = await import("@/app/api/dev/scene/route");
    // No peer stamp: in a unit test no server put one on the request, as for a request whose stamp was forged.
    expect((await POST(post('{"action":"pick"}'))).status).toBe(404);
    expect((await POST(post('{"action":"pick"}', { "content-type": "application/json", "x-arena-peer": "guess direct 127.0.0.1" }))).status).toBe(404);
  });
});
