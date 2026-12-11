/**
 * Live matches through the arena with a fake API client: storage, the
 * retry rule, the fall back to recordings, the health probe, and the blind.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ARENA_TIMINGS } from "@config/arena";
import { AKAMAI_MODELS, drawModels, getModel } from "@config/models";
import type { Arena } from "@/server/arena/arena";
import { NO_GUESS } from "@/server/inference/judge";
import { applyEvent, initialArenaState } from "@/shared/arena-state";
import type { ArenaEvent, ArenaState } from "@/shared/protocol";
import { DRAWING, makeArena, phaseNames, runMatches, runUntil, watch, type TestArena } from "../helpers/arena";
import { apiError, fakeClient, type FakeClientOptions } from "../helpers/fake-client";

const arenas: Arena[] = [];

async function liveArena(fake: ReturnType<typeof fakeClient>, options: Parameters<typeof makeArena>[0] = {}): Promise<TestArena> {
  const made = await makeArena({ client: fake.client, mode: "live", modeReason: null, ...options });
  arenas.push(made.arena);
  return made;
}

afterEach(() => {
  for (const arena of arenas.splice(0)) arena.stop();
});

const DEVICE = "booth-device-1";

function draws(fake: ReturnType<typeof fakeClient>) {
  return fake.requests.filter((r) => r.kind === "draw");
}

describe("a live match", () => {
  it("waits at the picker, draws only after the countdown and returns to idle", async () => {
    const fake = fakeClient({ draw: () => ({ content: DRAWING }) });
    const { arena, clock } = await liveArena(fake, { autoPlay: false, timings: { countdownMs: ARENA_TIMINGS.countdownMs } });
    const booth = watch(arena);
    await clock.advance(2 * ARENA_TIMINGS.attractIdleMs);
    expect(arena.phase).toBe("pick");
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "mona-lisa" });
    expect(arena.phase).toBe("countdown");
    expect(watch(arena, "watch").state.endsAt).toBe(clock.now() + ARENA_TIMINGS.countdownMs);
    await clock.advance(ARENA_TIMINGS.countdownMs - 1);
    expect(draws(fake)).toHaveLength(0);
    await clock.advance(1);
    expect(draws(fake)).toHaveLength(2);
    await runMatches(clock, booth);
    await clock.advance(2 * ARENA_TIMINGS.attractIdleMs);
    expect(arena.phase).toBe("pick");
    expect(draws(fake)).toHaveLength(2);
  });

  it("deals the whole drawing roster before reshuffling, including across odd deck boundaries", async () => {
    const fake = fakeClient({ draw: () => ({ content: DRAWING }) });
    const { arena, clock } = await liveArena(fake);
    const booth = watch(arena);
    const pool = drawModels().map((model) => model.id).sort();
    await runMatches(clock, booth, pool.length * 2, 2_000_000);
    const pairs = booth.of("reveal").map(({ a, b }) => [a.modelId, b.modelId]);
    expect(pairs.every(([a, b]) => a !== b)).toBe(true);
    const slots = pairs.flat();
    for (let i = 0; i < slots.length; i += pool.length) {
      expect(slots.slice(i, i + pool.length).sort()).toEqual(pool);
    }
  });

  it("is stored at the reveal, and the leaderboard updates right after", async () => {
    const fake = fakeClient({
      draw: () => ({ content: DRAWING, usage: true }),
      judge: () => '{"guess": "pelican on a bicycle", "confidence": 80}',
    });
    const { arena, clock, store } = await liveArena(fake);
    const seeded = store.countMatches("test");
    const before = new Map(arena.snapshot().leaderboard.map((row) => [row.modelId, row]));
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    await runMatches(clock, booth);

    const [start] = booth.of("match.start");
    expect(start).toMatchObject({ source: "live", prompt: "A pelican riding a bicycle" });
    expect(fake.requests.map((r) => r.kind).sort()).toEqual(["draw", "draw", "embed", "judge", "judge"]);
    expect(store.countMatches("test")).toBe(seeded + 1);
    const record = store.getMatch(start.matchId)!;
    expect(record).toMatchObject({ source: "live", promptKind: "card", attract: false, decidedBy: "judge" });
    expect(record.a.svg).toMatch(/^<svg/);
    expect(record.a.judge).toMatchObject({ guess: "pelican on a bicycle", confidence: 80 });
    expect(store.getImage(start.matchId, "a")).not.toBeNull();
    expect(store.getImage(start.matchId, "b")).not.toBeNull();

    const types = booth.events.map((e) => e.type);
    expect(types.indexOf("leaderboard")).toBe(types.indexOf("reveal") + 1);
    const [reveal] = booth.of("reveal");
    const rows = booth.of("leaderboard")[0].rows;
    for (const card of [reveal.a, reveal.b]) {
      expect(rows.find((r) => r.modelId === card.modelId)?.matches).toBe(before.get(card.modelId)!.matches + 1);
    }
    const winner = reveal[reveal.winner].modelId;
    expect(rows.find((r) => r.modelId === winner)!.rating).toBeGreaterThan(before.get(winner)!.rating);
    const [added] = booth.of("gallery.add");
    expect(added.item).toMatchObject({ matchId: start.matchId, winner: reveal.winner, winnerModelId: reveal[reveal.winner].modelId });
    expect(booth.state.gallery[0].matchId).toBe(start.matchId);
    // The reveal links to the stored match, for /m/<id> and its share card.
    expect(reveal.shareId).toBe(start.matchId);
  });

  it("stores an attract match as attract", async () => {
    const fake = fakeClient({ draw: () => ({ content: DRAWING }) });
    const { arena, clock, store } = await liveArena(fake);
    const booth = watch(arena);
    await runMatches(clock, booth);
    const [start] = booth.of("match.start");
    expect(start.attract).toBe(true);
    expect(store.getMatch(start.matchId)).toMatchObject({ attract: true, promptKind: "attract" });
  });

  it("shows No guess when the judge call fails, and still finishes the match", async () => {
    const fake = fakeClient({ draw: () => ({ content: DRAWING }), judge: () => apiError(500, "boom") });
    const { arena, clock } = await liveArena(fake);
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    await runMatches(clock, booth);
    expect(booth.of("judge.result").map((e) => [e.guess, e.similarity, e.match])).toEqual([
      [NO_GUESS, 0, false],
      [NO_GUESS, 0, false],
    ]);
    expect(booth.of("reveal")).toHaveLength(1);
  });
});

describe("live failures", () => {
  it("retries a side that never answers once, with a third model", async () => {
    let calls = 0;
    const fake = fakeClient({ draw: () => (calls++ === 0 ? { hang: true } : { content: DRAWING }) });
    const { arena, clock, logs } = await liveArena(fake);
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    await runMatches(clock, booth);

    const requests = draws(fake);
    expect(requests).toHaveLength(3);
    const [first, second, retry] = requests.map((r) => String(r.body.model));
    expect(retry).not.toBe(first);
    expect(retry).not.toBe(second);
    expect(booth.of("match.start")).toHaveLength(1);
    expect(booth.state.mode).toBe("live");
    const [reveal] = booth.of("reveal");
    expect([reveal.a.modelId, reveal.b.modelId]).toContain(retry);
    expect(reveal.a.dnf || reveal.b.dnf).toBe(false);
    expect(logs.some((line) => line.includes("Retrying with"))).toBe(true);
    // The retried side's timer kept running from the first attempt.
    const side = reveal.a.modelId === retry ? "a" : "b";
    const shown = booth.of("draw.telemetry").filter((e) => e.side === side);
    expect(Math.max(...shown.map((e) => e.elapsedMs))).toBeGreaterThanOrEqual(ARENA_TIMINGS.firstTokenTimeoutMs);
  });

  it("falls back to a recorded match when a second side never answers, and switches to replay", async () => {
    const fake = fakeClient({ draw: () => ({ hang: true }) });
    const { arena, clock, logs } = await liveArena(fake);
    const booth = watch(arena);
    const result = arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    await runUntil(clock, () => booth.of("match.start").length === 2);

    const [live, replay] = booth.of("match.start");
    expect(live.source).toBe("live");
    expect(replay).toMatchObject({ source: "replay", prompt: "A pelican riding a bicycle", attract: false });
    // The player's ticket carries over, so whoever picked can follow the new match.
    expect(replay.ticket).toBe(result.ok && "ticket" in result ? result.ticket : null);
    expect(booth.of("mode")).toEqual([{ type: "mode", mode: "replay" }]);
    expect(clock.now() - booth.phases[0].now).toBe(ARENA_TIMINGS.firstTokenTimeoutMs);
    expect(draws(fake)).toHaveLength(3);
    expect(draws(fake).every((r) => r.signal?.aborted)).toBe(true);
    expect(logs.some((line) => line.includes("Playing a recorded match instead"))).toBe(true);

    await runMatches(clock, booth);
    expect(booth.of("reveal")).toHaveLength(1);
    expect(booth.of("reveal")[0].a.modelId).toBe("nvidia-nemotron-3.5-super-vl");
  });

  it("goes straight to a recording on HTTP 429, without a retry", async () => {
    const fake = fakeClient({ draw: () => ({ error: apiError(429, "Rate limit reached for requests") }) });
    const { arena, clock } = await liveArena(fake);
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "fox-headphones" });
    await runUntil(clock, () => booth.of("match.start").length === 2, 1_000);
    expect(draws(fake)).toHaveLength(2);
    expect(booth.of("match.start")[1].source).toBe("replay");
    expect(booth.state.mode).toBe("replay");
  });

  it("probes GET /models every minute in replay, and goes live again when it answers", async () => {
    let up = false;
    let drawUp = false;
    const options: FakeClientOptions = {
      draw: () => (drawUp ? { content: DRAWING } : { error: apiError(429, "Rate limit") }),
      models: () => (up ? ["gpt-oss-120b"] : new Error("connection refused")),
    };
    const fake = fakeClient(options);
    const { arena, clock } = await liveArena(fake);
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "fox-headphones" });
    await runUntil(clock, () => booth.state.mode === "replay", 1_000);
    // The recorded match starts the moment the live one fails.
    const failedAt = booth.phases.filter((p) => p.phase === "draw")[1].now;

    await runUntil(clock, () => fake.requests.some((r) => r.kind === "models"));
    const probedAt = clock.now();
    expect(probedAt - failedAt).toBeGreaterThanOrEqual(ARENA_TIMINGS.liveProbeMs);
    expect(probedAt - failedAt).toBeLessThan(ARENA_TIMINGS.liveProbeMs + 100);
    expect(booth.state.mode).toBe("replay");

    up = true;
    drawUp = true;
    await runUntil(clock, () => booth.state.mode === "live", ARENA_TIMINGS.liveProbeMs + 1_000);
    expect(fake.requests.filter((r) => r.kind === "models")).toHaveLength(2);
    // The match that was playing finishes as a replay; the next one is live.
    await runUntil(clock, () => booth.state.phase === "pick");
    await clock.advance(1_000);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    expect(booth.state.match?.source).toBe("live");
  });

  it("does not probe after the operator chose replay", async () => {
    const fake = fakeClient({ draw: () => ({ content: DRAWING }) });
    const { arena, clock } = await liveArena(fake);
    watch(arena);
    arena.command({ type: "setMode", deviceId: DEVICE, mode: "replay" }, { admin: true });
    await clock.advance(ARENA_TIMINGS.liveProbeMs * 3);
    expect(fake.requests.filter((r) => r.kind === "models")).toEqual([]);
    expect(arena.mode).toBe("replay");
  });

  it("with no recording to fall back on, a side that never answers did not finish", async () => {
    const fake = fakeClient({ draw: () => ({ hang: true }) });
    const { arena, clock } = await liveArena(fake, { replays: [] });
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    await runMatches(clock, booth);
    expect(booth.of("match.start")).toHaveLength(1);
    expect(phaseNames(booth)).toEqual(["draw", "judge", "reveal", "gallery", "pick"]);
    for (const side of ["a", "b"] as const) {
      expect(booth.of("draw.status").filter((e) => e.side === side).at(-1)?.status).toBe("dnf");
    }
    expect(booth.state.mode).toBe("live");
  });
});

/** Every catalog id, name, and provider, lowercased. */
const IDENTITY_TERMS = AKAMAI_MODELS.flatMap((m) => [m.id, m.name, m.provider]).map((t) => t.toLowerCase());

/** The events a viewer can see before the names flip: everything up to the reveal, minus the board of past matches. */
function preReveal(events: ArenaEvent[]): unknown[] {
  const end = events.findIndex((e) => e.type === "reveal");
  return events
    .slice(0, end === -1 ? events.length : end)
    .filter((e) => e.type !== "leaderboard" && e.type !== "gallery.add")
    .map((e) => (e.type === "snapshot" ? { ...e, state: { ...e.state, leaderboard: [], gallery: [] } } : e));
}

/** Between the start of a match and its reveal, the board of past matches must not change: a new match count would name the players. */
function assertBoardStill(events: ArenaEvent[]): void {
  // A client that joined mid-match has the match in its first snapshot instead of a match.start.
  const start = Math.max(0, events.findIndex((e) => e.type === "match.start"));
  const reveal = events.findIndex((e) => e.type === "reveal");
  expect(reveal).toBeGreaterThan(start);
  const during = events.slice(start, reveal);
  expect(during.filter((e) => e.type === "leaderboard" || e.type === "gallery.add").map((e) => e.type)).toEqual([]);
}

function assertBlind(shown: unknown[], accents: string[]): void {
  const text = JSON.stringify(shown).toLowerCase();
  for (const term of IDENTITY_TERMS) expect(text.includes(term), `"${term}" appears before the reveal`).toBe(false);
  // Drawings may use any color, including a model's accent. Nothing else may.
  const outsideDrawings = JSON.stringify(shown.filter((e) => (e as ArenaEvent).type !== "draw.op")).toLowerCase();
  for (const accent of accents) expect(outsideDrawings.includes(accent.toLowerCase()), `accent ${accent} appears before the reveal`).toBe(false);
}

describe("the blind", () => {
  it("names no model before the reveal in a live match, even when the models and the judge try", async () => {
    const fake = fakeClient({
      draw: (id) => ({
        reasoning: [`I am ${getModel(id)?.name}, made by `, `${getModel(id)?.provider}. Let me draw. `],
        content: [
          DRAWING[0],
          `<text x="20" y="40">Drawn by ${getModel(id)?.name} (${id})</text>`,
          ...DRAWING.slice(1),
        ],
        usage: true,
      }),
      judge: () => '{"guess": "Kimi K3 and Qwen logos", "confidence": 70}',
    });
    const { arena, clock } = await liveArena(fake);
    const boardBefore = arena.snapshot().leaderboard;
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    // A screen that joins mid-draw gets a snapshot; it must be blind too.
    await runUntil(clock, () => booth.of("draw.op").length > 3);
    const late = watch(arena, "watch");
    const lateSnapshot = late.events[0];
    expect(lateSnapshot.type === "snapshot" && lateSnapshot.state.leaderboard).toEqual(boardBefore);
    await runMatches(clock, booth);
    assertBoardStill(booth.events);
    assertBoardStill(late.events);

    const [reveal] = booth.of("reveal");
    const accents = [reveal.a.accentColor, reveal.b.accentColor];
    expect(booth.of("draw.reasoning").length).toBeGreaterThan(0);
    assertBlind(preReveal(booth.events), accents);
    assertBlind(preReveal(late.events), accents);
    // After the reveal the names are there.
    expect(JSON.stringify(booth.events).includes(reveal.a.name)).toBe(true);
  });

  it("names no model before the reveal in replay matches", async () => {
    const { arena, clock } = await makeArena();
    arenas.push(arena);
    const booth = watch(arena);
    await runMatches(clock, booth, 3);
    const matches: ArenaEvent[][] = [];
    let current: ArenaEvent[] = [];
    for (const event of booth.events) {
      if (event.type === "match.start") {
        if (current.length) matches.push(current);
        current = [];
      }
      current.push(event);
    }
    matches.push(current);
    for (const events of matches.filter((m) => m.some((e) => e.type === "reveal"))) {
      const [reveal] = events.filter((e): e is Extract<ArenaEvent, { type: "reveal" }> => e.type === "reveal");
      assertBlind(preReveal(events), [reveal.a.accentColor, reveal.b.accentColor]);
      assertBoardStill(events);
    }
  });
});

describe("reconnect", () => {
  it("a client that joins mid-match gets a snapshot equal to everything before it", async () => {
    const fake = fakeClient({ draw: () => ({ content: DRAWING, reasoning: ["Plan: ", "a fish."], delayMs: 1 }) });
    const { arena, clock } = await liveArena(fake);
    const first = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    await runUntil(clock, () => first.of("draw.op").length > 0, 5_000, 1);

    const second = watch(arena);
    expect(second.events[0].type).toBe("snapshot");
    expect(second.state).toEqual(first.state);
    expect(arena.snapshot()).toEqual(first.state);

    for (const phase of ["judge", "vote", "reveal", "gallery"] as const) {
      await runUntil(clock, () => first.state.phase === phase);
      const joiner = watch(arena);
      expect(joiner.state, phase).toEqual(first.state);
      joiner.unsubscribe();
    }
    await runMatches(clock, first);
    expect(second.state).toEqual(first.state);
  });

  it("the server's state is the client reducer applied to every event", async () => {
    const { arena, clock } = await makeArena();
    arenas.push(arena);
    const booth = watch(arena);
    await runMatches(clock, booth, 2);
    let state: ArenaState = initialArenaState();
    for (const event of booth.events) state = applyEvent(state, event);
    expect(state).toEqual(arena.snapshot());
  });
});
