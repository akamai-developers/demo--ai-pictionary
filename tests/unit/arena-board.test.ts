/**
 * The board: first-launch seeding, per-event scope, what replay matches
 * do to the gallery, the shared reducer, and ids.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ARENA_RULES } from "@config/arena";
import { AKAMAI_MODELS, rankedModels } from "@config/models";
import type { Arena } from "@/server/arena/arena";
import { MATCH_ID_PATTERN, newMatchId, newTicket, seedMatchId } from "@/server/arena/ids";
import { seedEvent } from "@/server/arena/seed";
import { publicMatch } from "@/server/board";
import { ArenaStore } from "@/server/store";
import { blindRedactor } from "@/server/svg/redact";
import { applyEvent, applyEvents, initialArenaState } from "@/shared/arena-state";
import type { ArenaEvent, GalleryItem } from "@/shared/protocol";
import { A_WINS, REPLAYS, fakeRasterize, makeArena, runMatches, runUntil, watch } from "../helpers/arena";

const arenas: Arena[] = [];

async function setup(options: Parameters<typeof makeArena>[0] = {}) {
  const made = await makeArena(options);
  arenas.push(made.arena);
  return made;
}

afterEach(() => {
  for (const arena of arenas.splice(0)) arena.stop();
});

describe("first-launch seed", () => {
  it("stores every recording once in an empty event, with both PNGs", async () => {
    const store = ArenaStore.memory();
    const { arena } = await setup({ store });
    expect(store.countMatches("test")).toBe(REPLAYS.length);
    const record = store.getMatch(seedMatchId("test", "pelican-bicycle"))!;
    expect(record).toMatchObject({ source: "seed", eventName: "test", prompt: "A pelican riding a bicycle", decidedBy: "judge" });
    expect(record.a.svg).toMatch(/^<svg/);
    expect(record.a.judge).not.toBeNull();
    expect(store.getImage(record.id, "a")).not.toBeNull();
    expect(store.getImage(record.id, "b")).not.toBeNull();

    const state = arena.snapshot();
    expect(state.gallery).toHaveLength(Math.min(ARENA_RULES.galleryMax, REPLAYS.length));
    expect(state.leaderboard).toHaveLength(rankedModels().length);
    expect(state.leaderboard.some((row) => row.matches > 0)).toBe(true);

    // A second start on the same database adds nothing.
    await setup({ store });
    expect(store.countMatches("test")).toBe(REPLAYS.length);
  });

  it("skips a recording that cannot be drawn and stores the rest, all at once", async () => {
    const store = ArenaStore.memory();
    const logs: string[] = [];
    let renders = 0;
    let broken: string | null = null;
    // The renderer fails on the fourth recording's first drawing every time, as it does on a drawing that crashes it.
    const rasterize = async (svg: string) => {
      renders += 1;
      if (renders === 7) broken = svg;
      if (svg === broken) throw new Error("The renderer stopped (SIGABRT).");
      return fakeRasterize(svg);
    };
    const stored = await seedEvent({ store, eventName: "test", replays: REPLAYS, rasterize, redact: blindRedactor(), now: 1_764_000_000_000, log: (line) => logs.push(line) });
    expect(stored).toBe(REPLAYS.length - 1);
    expect(store.countMatches("test")).toBe(REPLAYS.length - 1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/Skipped recording .*could not be drawn/);

    // A renderer that fails once (slow to start on a cold machine) costs nothing: the recording is tried again.
    const flaky = ArenaStore.memory();
    let tries = 0;
    const once = async (svg: string) => {
      tries += 1;
      if (tries === 7) throw new Error("The render took over 2500 ms.");
      return fakeRasterize(svg);
    };
    expect(await seedEvent({ store: flaky, eventName: "test", replays: REPLAYS, rasterize: once, redact: blindRedactor(), now: 1_764_000_000_000 })).toBe(REPLAYS.length);
    flaky.close();

    // Nothing is stored until every recording was tried: a start that dies halfway leaves a new event new.
    const empty = ArenaStore.memory();
    let calls = 0;
    const dying = async (svg: string) => {
      calls += 1;
      if (calls > 6) await new Promise(() => undefined);
      return fakeRasterize(svg);
    };
    void seedEvent({ store: empty, eventName: "test", replays: REPLAYS, rasterize: dying, redact: blindRedactor(), now: 1_764_000_000_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(empty.countMatches("test")).toBe(0);
    store.close();
    empty.close();
  });

  it("seeds a new event on its own and leaves the old one alone", async () => {
    const store = ArenaStore.memory();
    await setup({ store });
    const { arena } = await setup({ store, eventName: "kubecon" });
    expect(store.countMatches("kubecon")).toBe(REPLAYS.length);
    expect(store.countMatches("test")).toBe(REPLAYS.length);
    expect(arena.snapshot().gallery.every((item) => item.matchId.startsWith(seedMatchId("kubecon", "").slice(0, 7)))).toBe(true);
  });

  it("keeps an existing event's ratings while newly bundled recordings can still be shared", async () => {
    const store = ArenaStore.memory();
    await setup({ store, replays: REPLAYS.slice(0, 1) });
    const { arena, clock } = await setup({ store });
    expect(store.countMatches("test")).toBe(1);
    const next = REPLAYS[1];
    const booth = watch(arena);
    arena.devPlay(next);
    await runMatches(clock, booth);
    const id = booth.of("reveal")[0].shareId;
    expect(id).toBeTruthy();
    expect(store.getShareable(id!)?.record.prompt).toBe(next.prompt);
    expect(store.countMatches("test")).toBe(1);
  });

  it("runs with no database: nothing stored, every model at the start rating", async () => {
    const { arena, clock } = await setup({ store: null });
    const booth = watch(arena);
    await runMatches(clock, booth);
    expect(booth.of("reveal")).toHaveLength(1);
    expect(booth.of("reveal")[0].shareId).toBeNull();
    expect(booth.of("gallery.add")).toEqual([]);
    expect(arena.snapshot().leaderboard.every((row) => row.rating === 1500 && row.matches === 0)).toBe(true);
  });
});

describe("replay matches", () => {
  it("are not stored, and their winner moves to the front of the gallery from the seeded copy", async () => {
    const store = ArenaStore.memory();
    const { arena, clock } = await setup({ store });
    const booth = watch(arena);
    const before = store.countMatches("test");
    await runMatches(clock, booth, 2);
    expect(store.countMatches("test")).toBe(before);
    const added = booth.of("gallery.add");
    expect(added).toHaveLength(2);
    const ids = new Set(REPLAYS.map((replay) => seedMatchId("test", replay.id)));
    for (const { item } of added) expect(ids.has(item.matchId)).toBe(true);
    // Each reveal links to the seeded copy of its recording.
    expect(booth.of("reveal").map((reveal) => reveal.shareId)).toEqual(added.map(({ item }) => item.matchId));
    expect(booth.state.gallery[0]).toEqual(added[1].item);
    // One item per stored match: the strip never shows the same match twice.
    const shown = booth.state.gallery.map((item) => item.matchId);
    expect(new Set(shown).size).toBe(shown.length);
    expect(booth.of("leaderboard")).toEqual([]);
  });
});

describe("share links for replay matches", () => {
  async function pickAndVote(votes: ("a" | "b")[]) {
    const store = ArenaStore.memory();
    const made = await setup({ store, replays: [A_WINS] });
    const booth = watch(made.arena);
    made.arena.command({ type: "pick", deviceId: "share-device", cardId: "pelican-bicycle" });
    await runUntil(made.clock, () => booth.state.phase === "vote");
    const matchId = booth.state.match!.matchId;
    // Not the booth's own votes: those end the vote at the first one, and here every vote must count.
    const remote = { sender: { address: "192.168.1.23", trusted: false, wake: false } };
    votes.forEach((side, i) => made.arena.command({ type: "vote", deviceId: `share-voter-${i}`, matchId, side }, remote));
    await runMatches(made.clock, booth);
    return { ...made, store, booth, matchId };
  }

  it("point at the recording when the match ended as it was recorded", async () => {
    const { store, booth, matchId } = await pickAndVote([]);
    const recordingId = seedMatchId("test", A_WINS.id);
    expect(booth.of("reveal")[0]).toMatchObject({ winner: "a", decidedBy: "judge", shareId: recordingId });
    expect(store.getPlay(matchId)).toBeNull();
  });

  it("keep the crowd's result as a play, so the link shows what the crowd decided", async () => {
    const { store, booth, matchId } = await pickAndVote(["b", "b", "a"]);
    const recordingId = seedMatchId("test", A_WINS.id);
    const [reveal] = booth.of("reveal");
    expect(reveal).toMatchObject({ winner: "b", decidedBy: "crowd", shareId: matchId });
    expect(store.getPlay(matchId)).toMatchObject({ recordingId, votes: { a: 1, b: 2, voters: 3 }, winner: "b", decidedBy: "crowd" });
    const shown = store.getShareable(matchId)!;
    expect(shown.record).toMatchObject({ id: matchId, prompt: A_WINS.prompt, winner: "b", decidedBy: "crowd", votes: { a: 1, b: 2, voters: 3 } });
    expect(shown.imagesFrom).toBe(recordingId);
    // The match itself is still not stored, and the gallery still points at the recording.
    expect(store.getMatch(matchId)).toBeNull();
    expect(booth.of("gallery.add")[0].item.matchId).toBe(recordingId);
  });
});

describe("applyEvent", () => {
  const item = (matchId: string): GalleryItem => ({
    matchId,
    prompt: "p",
    winner: "a",
    winnerModelId: "kimi-k3",
    winnerName: "Kimi K3",
    imageUrl: `/api/matches/${matchId}/a.png`,
    createdAt: 0,
  });

  it("builds a match from events and clears it back in pick", () => {
    const events: ArenaEvent[] = [
      { type: "match.start", matchId: "m1", prompt: "A fox", source: "live", attract: false, ticket: "t1" },
      { type: "phase", phase: "draw", matchId: "m1", endsAt: 45_000, now: 0 },
      { type: "draw.status", side: "a", status: "thinking" },
      { type: "draw.reasoning", side: "a", text: "Plan " },
      { type: "draw.reasoning", side: "a", text: "a fox." },
      { type: "draw.op", side: "b", op: { kind: "open", node: 0, parent: null, tag: "svg", attrs: { viewBox: "0 0 400 400" } } },
      { type: "draw.telemetry", side: "b", ttftMs: 200, firstStrokeMs: null, elapsedMs: 500, tokens: 12, tokensPerSec: 40 },
      { type: "judge.result", side: "a", guess: "fox", confidence: 90, similarity: 0.8, match: true },
      { type: "vote.tally", a: 2, b: 1, voters: 3 },
    ];
    const state = applyEvents(initialArenaState(), events);
    expect(state.phase).toBe("draw");
    expect(state.match).toMatchObject({ matchId: "m1", ticket: "t1", votes: { a: 2, b: 1, voters: 3 } });
    expect(state.match!.sides.a).toMatchObject({ status: "thinking", reasoning: "Plan a fox.", judge: { guess: "fox", match: true } });
    expect(state.match!.sides.b.ops).toHaveLength(1);
    expect(state.match!.sides.b.telemetry).toEqual({ ttftMs: 200, firstStrokeMs: null, elapsedMs: 500, tokens: 12, tokensPerSec: 40 });
    const back = applyEvent(state, { type: "phase", phase: "pick", matchId: null, endsAt: null, now: 1 });
    expect(back.match).toBeNull();
    // Nothing is mutated.
    expect(state.match!.sides.a.status).toBe("thinking");
  });

  it("keeps only the tail of long reasoning", () => {
    let state = applyEvent(initialArenaState(), { type: "match.start", matchId: "m1", prompt: "p", source: "live", attract: false, ticket: null });
    for (let i = 0; i < 100; i++) state = applyEvent(state, { type: "draw.reasoning", side: "a", text: `${i} `.padEnd(50, ".") });
    const reasoning = state.match!.sides.a.reasoning;
    expect(reasoning.length).toBe(ARENA_RULES.reasoningKeepChars);
    expect(reasoning.endsWith(`99 `.padEnd(50, "."))).toBe(true);
  });

  it("puts a new gallery item first, once per match, up to the limit", () => {
    let state = initialArenaState();
    for (let i = 0; i < ARENA_RULES.galleryMax + 3; i++) state = applyEvent(state, { type: "gallery.add", item: item(`m${i}`) });
    expect(state.gallery).toHaveLength(ARENA_RULES.galleryMax);
    expect(state.gallery[0].matchId).toBe(`m${ARENA_RULES.galleryMax + 2}`);
    state = applyEvent(state, { type: "gallery.add", item: item("m5") });
    expect(state.gallery[0].matchId).toBe("m5");
    expect(state.gallery.filter((g) => g.matchId === "m5")).toHaveLength(1);
  });

  it("ignores match events when there is no match, and a snapshot replaces everything", () => {
    const empty = initialArenaState();
    expect(applyEvent(empty, { type: "draw.status", side: "a", status: "done" })).toBe(empty);
    expect(applyEvent(empty, { type: "heartbeat", now: 5 })).toBe(empty);
    const replaced = initialArenaState({ phase: "vote", eventName: "another" });
    expect(applyEvent(empty, { type: "snapshot", state: replaced, now: 0 })).toBe(replaced);
  });
});

describe("ids", () => {
  it("match ids and tickets never contain a vowel or an l, so they spell no model name", () => {
    for (let i = 0; i < 500; i++) {
      const id = newMatchId();
      expect(id).toMatch(/^m[2-9b-df-hj-km-np-tv-xz]{10}$/);
      expect(MATCH_ID_PATTERN.test(id)).toBe(true);
      expect(newTicket()).toMatch(/^t[2-9b-df-hj-km-np-tv-xz]{8}$/);
    }
  });

  it("seed ids are stable per event and recording", () => {
    expect(seedMatchId("test", "fox")).toBe(seedMatchId("test", "fox"));
    expect(seedMatchId("test", "fox")).not.toBe(seedMatchId("other", "fox"));
    expect(MATCH_ID_PATTERN.test(seedMatchId("test", "a-very-long-recording-name-with-many-words"))).toBe(true);
  });
});

describe("publicMatch", () => {
  it("serves PNG URLs and catalog names, never the SVG", async () => {
    const store = ArenaStore.memory();
    await setup({ store });
    const record = store.getMatch(seedMatchId("test", "fox-headphones"))!;
    const shown = publicMatch(record);
    expect(shown.a.imageUrl).toBe(`/api/matches/${record.id}/a.png`);
    expect(shown.a.name).toBe(AKAMAI_MODELS.find((m) => m.id === record.a.modelId)!.name);
    expect(JSON.stringify(shown)).not.toContain("<svg");
    // Nor the event it is from: a match is served by id from any event in the file.
    expect(shown).not.toHaveProperty("eventName");
    expect(JSON.stringify(shown)).not.toContain('"test"');
  });
});
