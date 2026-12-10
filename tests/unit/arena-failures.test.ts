/**
 * Failure injection through the arena: every way the live API and the
 * models fail at a booth, on a fake client. Each test checks that the match
 * ends in a designed state (a drawing cut short, Did not finish, No guess,
 * or a recorded match), that the arena keeps running, and that no event a
 * screen sees carries error text.
 *
 * Covered elsewhere and not repeated here (tests/unit/arena-live.test.ts):
 * a model slow to send its first token is retried with a third model; two
 * that never answer fall back to a recording; HTTP 429 on a draw falls back
 * at once; a judge call that fails with HTTP 500 shows No guess; the probe
 * brings live back. The browser side of all of this runs against a fake
 * API server in tests/e2e/failures.spec.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ARENA_RULES, ARENA_TIMINGS } from "@config/arena";
import type { Arena } from "@/server/arena/arena";
import { NO_GUESS } from "@/server/inference/judge";
import type { ArenaEvent, LeaderboardRow } from "@/shared/protocol";
import { DRAWING, makeArena, phaseNames, runMatches, runUntil, watch, type TestArena, type Watcher } from "../helpers/arena";
import { apiError, connectionError, fakeClient, timeoutError, type FakeClientOptions } from "../helpers/fake-client";

const arenas: Arena[] = [];

async function liveArena(options: FakeClientOptions, extra: Parameters<typeof makeArena>[0] = {}) {
  const fake = fakeClient(options);
  const made: TestArena = await makeArena({ client: fake.client, mode: "live", modeReason: null, ...extra });
  arenas.push(made.arena);
  return { ...made, fake };
}

afterEach(() => {
  for (const arena of arenas.splice(0)) arena.stop();
});

const DEVICE = "booth-device-1";
const PICK = { type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" } as const;

/** Words that only an error message would put on screen. Model text (ops, reasoning) is not checked. */
const ERROR_TEXT = /\b(error|errors|exception|terminated|econn\w*|socket|timeout|timed out|rate limit|http \d{3}|status \d{3}|stack|undefined|nan)\b/i;

function assertCleanEvents(events: ArenaEvent[]): void {
  for (const event of events) {
    if (event.type === "draw.op" || event.type === "draw.reasoning") continue;
    const text = JSON.stringify(event);
    expect(ERROR_TEXT.test(text), `error text in a ${event.type} event: ${text.slice(0, 200)}`).toBe(false);
  }
}

function lastStatus(booth: Watcher, side: "a" | "b") {
  return booth.of("draw.status").filter((e) => e.side === side).at(-1)?.status;
}

/**
 * What the tower shows: order, rating, wins, losses. A match where neither
 * side finished still counts as played (the store counts appearances), but
 * never moves a rating or a win or loss.
 */
function board(rows: readonly LeaderboardRow[]) {
  return rows.map((r) => [r.rank, r.modelId, r.rating, r.wins, r.losses]);
}

function draws(fake: ReturnType<typeof fakeClient>) {
  return fake.requests.filter((r) => r.kind === "draw");
}

const GARBAGE = [
  "Sure! Here is a drawing of a pelican:\n```svg\n",
  "<svg><bogus>\u0000\u0007 �</bogus><script>alert(1)</script><foreignObject><p>hi</p></foreignObject>",
  "</svg>\n```\nI hope you like it.",
];

describe("the API is down when the booth starts", () => {
  const down: FakeClientOptions = {
    draw: () => ({ error: connectionError() }),
    judge: () => connectionError(),
    embed: () => connectionError(),
    models: () => connectionError(),
  };

  it("the start-up check finds it: the first match plays a recording and no draw request is sent", async () => {
    const { arena, clock, fake, logs } = await liveArena(down, { probeOnStart: true });
    await runUntil(clock, () => arena.mode === "replay", 1_000);
    expect(logs.some((line) => line.includes("did not answer at start"))).toBe(true);

    const booth = watch(arena);
    arena.command(PICK);
    await runMatches(clock, booth);
    expect(booth.of("match.start").map((e) => e.source)).toEqual(["replay"]);
    expect(booth.of("match.start")[0].prompt).toBe("A pelican riding a bicycle");
    expect(booth.of("reveal")).toHaveLength(1);
    expect(draws(fake)).toEqual([]);
    // It keeps asking, once a minute.
    await runUntil(clock, () => fake.requests.filter((r) => r.kind === "models").length >= 2, ARENA_TIMINGS.liveProbeMs + 1_000);
    assertCleanEvents(booth.events);
  });

  it("with the API up, the start-up check changes nothing", async () => {
    const { arena, clock, fake } = await liveArena({ draw: () => ({ content: DRAWING }) }, { probeOnStart: true });
    await clock.advance(1_000);
    expect(arena.mode).toBe("live");
    expect(fake.requests.map((r) => r.kind)).toEqual(["models"]);
  });

  it("without the check, the first match fails over to a recording at once, with the player's ticket", async () => {
    const { arena, clock, fake } = await liveArena(down);
    const booth = watch(arena);
    const result = arena.command(PICK);
    await runUntil(clock, () => booth.of("match.start").length === 2, 1_000);
    const [live, replay] = booth.of("match.start");
    expect([live.source, replay.source]).toEqual(["live", "replay"]);
    expect(replay.ticket).toBe(result.ok && "ticket" in result ? result.ticket : "missing");
    // A connection error is not retried with another model: the next request would fail the same way.
    expect(draws(fake)).toHaveLength(2);
    const drawPhases = booth.phases.filter((p) => p.phase === "draw");
    expect(drawPhases[1].now - drawPhases[0].now).toBeLessThan(100);
    await runMatches(clock, booth);
    expect(booth.state.mode).toBe("replay");
    assertCleanEvents(booth.events);
  });
});

describe("the API dies in the middle of a match", () => {
  it("each side keeps what it drew, the match finishes live, and the next match plays a recording", async () => {
    // Three chunks: the root, the sky, the body. Then the socket closes.
    const { arena, clock, store, logs } = await liveArena({ draw: () => ({ content: DRAWING, usage: true, failAfter: { chunks: 3 } }) });
    const booth = watch(arena);
    arena.command(PICK);
    await runMatches(clock, booth);

    expect(lastStatus(booth, "a")).toBe("done");
    expect(lastStatus(booth, "b")).toBe("done");
    const [start] = booth.of("match.start");
    const record = store.getMatch(start.matchId)!;
    expect(record.source).toBe("live");
    expect(record.a.svg).toMatch(/<ellipse[^>]*\/>.*<\/svg>$/s);
    expect(record.a.svg).not.toContain("<circle");
    // The arena noticed at the end of the draw, before the judge.
    const types = booth.events.map((e) => (e.type === "phase" ? `phase:${e.phase}` : e.type));
    expect(types.indexOf("mode")).toBeGreaterThan(-1);
    expect(types.indexOf("mode")).toBeLessThan(types.indexOf("phase:judge"));
    expect(booth.of("mode")).toEqual([{ type: "mode", mode: "replay" }]);
    expect(logs.some((line) => line.includes("failed mid-stream (connection error)"))).toBe(true);
    expect(booth.of("reveal")).toHaveLength(1);

    await clock.advance(1_000);
    arena.command({ ...PICK, cardId: "fox-headphones" });
    expect(booth.state.match?.source).toBe("replay");
    assertCleanEvents(booth.events);
  });

  it("dying before the first shape: neither side finished, no winner, and the board does not move", async () => {
    const { arena, clock } = await liveArena({ draw: () => ({ content: DRAWING, failAfter: { chunks: 1 } }) });
    const before = arena.snapshot().leaderboard;
    const booth = watch(arena);
    arena.command(PICK);
    await runMatches(clock, booth);

    expect(phaseNames(booth)).toEqual(["draw", "judge", "reveal", "gallery", "pick"]);
    expect(booth.of("draw.op")).toEqual([]);
    const [reveal] = booth.of("reveal");
    expect([reveal.a.dnf, reveal.b.dnf]).toEqual([true, true]);
    expect(booth.of("gallery.add")).toEqual([]);
    expect(booth.of("judge.result")).toEqual([]);
    expect(board(booth.state.leaderboard)).toEqual(board(before));
    expect(booth.state.mode).toBe("replay");
    assertCleanEvents(booth.events);
  });

  it("both streams going silent at once: the drawings are closed at the stall limit, and the next match plays a recording", async () => {
    const { arena, clock, logs } = await liveArena({ draw: () => ({ content: DRAWING, stallAfter: 3 }) });
    const booth = watch(arena);
    arena.command(PICK);
    await runUntil(clock, () => booth.state.phase === "judge");
    expect(lastStatus(booth, "a")).toBe("done");
    expect(lastStatus(booth, "b")).toBe("done");
    expect(booth.state.mode).toBe("replay");
    expect(logs.some((line) => line.includes("both streams went silent"))).toBe(true);
    await runMatches(clock, booth);
    assertCleanEvents(booth.events);
  });

  it("a rate limit on the judge: No guess on both sides, the match finishes, and the next one plays a recording", async () => {
    const { arena, clock, store } = await liveArena({
      draw: () => ({ content: DRAWING }),
      judge: () => apiError(429, "Rate limit reached for requests"),
    });
    const booth = watch(arena);
    arena.command(PICK);
    await runMatches(clock, booth);
    expect(booth.of("judge.result").map((e) => [e.guess, e.match])).toEqual([
      [NO_GUESS, false],
      [NO_GUESS, false],
    ]);
    expect(store.getMatch(booth.of("match.start")[0].matchId)?.source).toBe("live");
    expect(booth.of("mode")).toEqual([{ type: "mode", mode: "replay" }]);
    assertCleanEvents(booth.events);
  });

  it("a judge that times out counts as the API in trouble too", async () => {
    const { arena, clock } = await liveArena({ draw: () => ({ content: DRAWING }), judge: () => timeoutError() });
    const booth = watch(arena);
    arena.command(PICK);
    await runMatches(clock, booth);
    expect(booth.of("judge.result").map((e) => e.guess)).toEqual([NO_GUESS, NO_GUESS]);
    expect(booth.state.mode).toBe("replay");
    assertCleanEvents(booth.events);
  });

  it("a judge call that fails on its own (HTTP 500) is not the API being down: live stays on", async () => {
    const { arena, clock } = await liveArena({ draw: () => ({ content: DRAWING }), judge: () => apiError(500, "boom") });
    const booth = watch(arena);
    arena.command(PICK);
    await runMatches(clock, booth);
    expect(booth.state.mode).toBe("live");
  });
});

describe("a model sends nothing, or nothing usable", () => {
  it("empty output from one model: that side is retried with a third model and draws", async () => {
    let calls = 0;
    const { arena, clock, fake, logs } = await liveArena({ draw: () => (calls++ === 0 ? { empty: true } : { content: DRAWING }) });
    const booth = watch(arena);
    arena.command(PICK);
    await runMatches(clock, booth);

    const [first, second, retry] = draws(fake).map((r) => String(r.body.model));
    expect(draws(fake)).toHaveLength(3);
    expect(retry).not.toBe(first);
    expect(retry).not.toBe(second);
    expect(logs.some((line) => line.includes("(empty response). Retrying with"))).toBe(true);
    const [reveal] = booth.of("reveal");
    expect([reveal.a.dnf, reveal.b.dnf]).toEqual([false, false]);
    // The retried side never showed Did not finish on the way.
    expect(booth.of("draw.status").some((e) => e.status === "dnf")).toBe(false);
    expect(booth.state.mode).toBe("live");
    assertCleanEvents(booth.events);
  });

  it("empty output from every model: the match fails over to a recording at once", async () => {
    const { arena, clock } = await liveArena({ draw: () => ({ empty: true }) });
    const booth = watch(arena);
    arena.command(PICK);
    await runUntil(clock, () => booth.of("match.start").length === 2, 1_000);
    expect(booth.of("match.start")[1].source).toBe("replay");
    expect(booth.of("draw.status").some((e) => e.status === "dnf")).toBe(false);
    await runMatches(clock, booth);
    expect(booth.of("reveal")).toHaveLength(1);
    expect(booth.state.mode).toBe("replay");
    assertCleanEvents(booth.events);
  });

  it("garbage from one side: that side did not finish, the vote is skipped, and the other side wins", async () => {
    let calls = 0;
    const { arena, clock, store } = await liveArena({ draw: () => (calls++ === 0 ? { content: GARBAGE } : { content: DRAWING }) });
    const booth = watch(arena);
    arena.command(PICK);
    await runMatches(clock, booth);

    const [reveal] = booth.of("reveal");
    const dnfSide = reveal.a.dnf ? "a" : "b";
    const winner = dnfSide === "a" ? "b" : "a";
    expect(reveal[winner].dnf).toBe(false);
    expect(reveal.winner).toBe(winner);
    expect(lastStatus(booth, dnfSide)).toBe("dnf");
    expect(phaseNames(booth)).not.toContain("vote");
    // Nothing from the garbage reached the screen: no script, no foreign markup, no shapes.
    const tags = booth.of("draw.op").flatMap((e) => (e.op.kind === "open" ? [e.op.tag] : []));
    expect(tags.length).toBeGreaterThan(2);
    expect(tags.some((tag) => ["script", "foreignObject", "bogus", "p"].includes(tag))).toBe(false);
    expect(booth.of("draw.op").filter((e) => e.side === dnfSide)).toEqual([]);
    expect(store.getMatch(booth.of("match.start")[0].matchId)?.[dnfSide].dnf).toBe(true);
    expect(booth.of("gallery.add")[0].item.winner).toBe(winner);
    expect(booth.state.mode).toBe("live");
    assertCleanEvents(booth.events);
  });

  it("garbage from both sides: no winner, nothing in the gallery, the board does not move, and live stays on", async () => {
    const { arena, clock } = await liveArena({ draw: () => ({ content: GARBAGE }) });
    const before = arena.snapshot().leaderboard;
    const booth = watch(arena);
    arena.command(PICK);
    await runMatches(clock, booth);
    expect(phaseNames(booth)).toEqual(["draw", "judge", "reveal", "gallery", "pick"]);
    const [reveal] = booth.of("reveal");
    expect([reveal.a.dnf, reveal.b.dnf]).toEqual([true, true]);
    expect(booth.of("gallery.add")).toEqual([]);
    expect(board(booth.state.leaderboard)).toEqual(board(before));
    expect(booth.state.mode).toBe("live");
    assertCleanEvents(booth.events);
  });

  it("a judge that answers in prose: the text becomes the guess, with confidence 0", async () => {
    const { arena, clock } = await liveArena({
      draw: () => ({ content: DRAWING }),
      judge: () => "I think this is a pelican on a bike.\nIt has wheels.",
    });
    const booth = watch(arena);
    arena.command(PICK);
    await runMatches(clock, booth);
    for (const result of booth.of("judge.result")) {
      expect(result.guess).toBe("I think this is a pelican on a bike");
      expect(result.confidence).toBe(0);
    }
    assertCleanEvents(booth.events);
  });

  it("an embedding failure: guesses are scored by word overlap, and live stays on", async () => {
    const { arena, clock } = await liveArena({
      draw: () => ({ content: DRAWING }),
      judge: () => '{"guess": "pelican on a bike", "confidence": 80}',
      embed: () => apiError(500, "embedding model unavailable"),
    });
    const booth = watch(arena);
    arena.command(PICK);
    await runMatches(clock, booth);
    // Overlap: the subject "pelican" is named (0.6) and one of the prompt's three content words (0.4 / 3).
    expect(booth.of("judge.result").map((e) => [e.match, e.similarity])).toEqual([
      [true, 0.733],
      [true, 0.733],
    ]);
    expect(booth.state.mode).toBe("live");
    assertCleanEvents(booth.events);
  });
});

describe("limits that keep a booth day flat", () => {
  it("forgets rate-limit entries early when a flood of new device ids arrives", async () => {
    const { arena, clock } = await makeArena();
    arenas.push(arena);
    for (let i = 0; i <= ARENA_RULES.rateLimitEntriesMax + 50; i++) {
      arena.command({ type: "pick", deviceId: `flood-device-${String(i).padStart(6, "0")}`, cardId: "nope" });
    }
    // All within the last second, so none is old enough to forget: the oldest go anyway. The map
    // has a size it never passes, whatever the clock does (a dev scene stops it).
    expect(arena.rateLimitEntries).toBe(ARENA_RULES.rateLimitEntriesMax);
    const newest = `flood-device-${String(ARENA_RULES.rateLimitEntriesMax + 50).padStart(6, "0")}`;
    expect(arena.command({ type: "pick", deviceId: newest, cardId: "nope" })).toMatchObject({ error: "rate-limited" });
    await clock.advance(ARENA_RULES.commandIntervalMs);
    arena.command({ type: "pick", deviceId: "one-more-device", cardId: "nope" });
    expect(arena.rateLimitEntries).toBe(1);
  });
});
