/**
 * The arena state machine on a manual clock: phases, timings, votes, DNF,
 * attract mode, the queue, operator commands, and rate limits.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ARENA_RULES, ARENA_TIMINGS } from "@config/arena";
import { getCard } from "@config/prompts";
import { cleanCustomPrompt } from "@/server/arena/arena";
import { seedMatchId } from "@/server/arena/ids";
import { scoreFromRaw } from "@/server/inference/score";
import type { Arena } from "@/server/arena/arena";
import {
  A_WINS,
  DRAWING,
  REPLAYS,
  makeArena,
  phaseNames,
  runMatches,
  runUntil,
  syntheticReplay,
  watch,
  type TestArena,
} from "../helpers/arena";
import { fakeClient } from "../helpers/fake-client";

const arenas: Arena[] = [];

async function setup(options: Parameters<typeof makeArena>[0] = {}): Promise<TestArena> {
  const made = await makeArena(options);
  arenas.push(made.arena);
  return made;
}

afterEach(() => {
  for (const arena of arenas.splice(0)) arena.stop();
});

const DEVICE = "booth-device-1";
const other = (n: number) => `other-device-${n}`;
/** A command from another machine: not the booth, so its vote does not end the vote. */
const REMOTE = { sender: { address: "192.168.1.23", trusted: false, wake: false } };

describe("a full match", () => {
  it("runs a replay match through every phase with the configured timings", async () => {
    const { arena, clock } = await setup();
    const booth = watch(arena);
    const replay = REPLAYS.find((r) => r.id === "pelican-bicycle")!;
    const result = arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    expect(result).toMatchObject({ ok: true, result: "started" });

    await runMatches(clock, booth);
    expect(phaseNames(booth)).toEqual(["draw", "judge", "vote", "reveal", "gallery", "pick"]);
    const at = (phase: string) => booth.phases.find((p) => p.phase === phase)!.now;
    expect(at("vote") - at("judge")).toBeGreaterThanOrEqual(ARENA_TIMINGS.judgeMinMs);
    expect(at("reveal") - at("vote")).toBe(ARENA_TIMINGS.voteMs);
    expect(at("gallery") - at("reveal")).toBe(ARENA_TIMINGS.revealMs);
    expect(at("pick") - at("gallery")).toBe(ARENA_TIMINGS.galleryMs);
    // Draw ends when the slower recorded side ends, well inside the cap.
    expect(at("judge") - at("draw")).toBeLessThan(ARENA_TIMINGS.drawCapMs);
    expect(booth.phases[0].endsAt).toBe(at("draw") + ARENA_TIMINGS.drawCapMs);

    const [start] = booth.of("match.start");
    expect(start).toMatchObject({ prompt: replay.prompt, source: "replay", attract: false });
    expect(start.ticket).toBe(result.ok && result.result === "started" ? result.ticket : null);
    for (const side of ["a", "b"] as const) {
      expect(booth.of("draw.op").filter((e) => e.side === side).length, side).toBeGreaterThan(5);
      expect(booth.of("draw.status").filter((e) => e.side === side).at(-1)?.status).toBe("done");
      const judged = booth.of("judge.result").find((e) => e.side === side)!;
      const recorded = replay.sides[side].judge!;
      expect(judged.similarity).toBe(scoreFromRaw(recorded.raw, recorded.scorer).similarity);
    }
    const [reveal] = booth.of("reveal");
    expect(reveal.a.modelId).toBe(replay.sides.a.modelId);
    expect(reveal.b.modelId).toBe(replay.sides.b.modelId);
    expect(reveal.decidedBy).toBe("judge");
    const [added] = booth.of("gallery.add");
    expect(added.item.imageUrl).toBe(`/api/matches/${seedMatchId("test", replay.id)}/${reveal.winner}.png`);
    expect(booth.state.match).toBeNull();
    expect(booth.state.gallery[0].matchId).toBe(seedMatchId("test", replay.id));
  });

  it("holds the judge phase for the minimum even when the guesses come back at once", async () => {
    const { arena, clock } = await setup({ replays: [A_WINS] });
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    await runUntil(clock, () => booth.state.phase === "vote");
    const judge = booth.phases.find((p) => p.phase === "judge")!;
    const vote = booth.phases.find((p) => p.phase === "vote")!;
    expect(vote.now - judge.now).toBe(ARENA_TIMINGS.judgeMinMs);
    expect(judge.endsAt).toBe(judge.now + ARENA_TIMINGS.judgeMinMs);
  });

  it("plays a recording of the picked prompt in replay mode, and any recording otherwise", async () => {
    const { arena, clock } = await setup();
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "trex-ramen" });
    expect(booth.state.match?.prompt).toBe(getCard("trex-ramen")!.text);
    arena.command({ type: "skip", deviceId: "operator-1" }, { admin: true });
    await clock.advance(1_000);
    // No recording of this card: the headline shows the recording's own prompt.
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "llama-laptop" });
    const prompt = booth.state.match?.prompt;
    expect(REPLAYS.map((r) => r.prompt)).toContain(prompt);
    expect(booth.state.replayPrompts.length).toBeGreaterThanOrEqual(12);
  });
});

describe("votes", () => {
  async function toVote(options: Parameters<typeof makeArena>[0] = {}) {
    const made = await setup({ replays: [A_WINS], ...options });
    const booth = watch(made.arena);
    made.arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    await runUntil(made.clock, () => booth.state.phase === "vote");
    return { ...made, booth, matchId: booth.state.match!.matchId };
  }

  it("goes to the judge when nobody votes", async () => {
    const { clock, booth } = await toVote();
    await runMatches(clock, booth);
    expect(booth.of("reveal")[0]).toMatchObject({ winner: "a", decidedBy: "judge" });
    expect(booth.of("vote.tally")).toEqual([]);
  });

  it("lets the crowd overrule the judge", async () => {
    const { arena, clock, booth, matchId } = await toVote();
    expect(arena.command({ type: "vote", deviceId: other(1), matchId, side: "b" }, REMOTE)).toEqual({ ok: true, result: "voted" });
    expect(arena.command({ type: "vote", deviceId: other(2), matchId, side: "b" }, REMOTE)).toEqual({ ok: true, result: "voted" });
    await runMatches(clock, booth);
    expect(booth.of("reveal")[0]).toMatchObject({ winner: "b", decidedBy: "crowd" });
    expect(booth.of("vote.tally").at(-1)).toMatchObject({ a: 0, b: 2, voters: 2 });
  });

  it("goes to the judge on a tie", async () => {
    const { arena, clock, booth, matchId } = await toVote();
    arena.command({ type: "vote", deviceId: other(1), matchId, side: "a" }, REMOTE);
    arena.command({ type: "vote", deviceId: other(2), matchId, side: "b" }, REMOTE);
    await runMatches(clock, booth);
    expect(booth.of("reveal")[0]).toMatchObject({ winner: "a", decidedBy: "judge" });
  });

  it("counts one vote per device, and a device can change it", async () => {
    const { arena, clock, booth, matchId } = await toVote();
    arena.command({ type: "vote", deviceId: other(1), matchId, side: "a" }, REMOTE);
    await clock.advance(ARENA_RULES.commandIntervalMs);
    arena.command({ type: "vote", deviceId: other(1), matchId, side: "b" }, REMOTE);
    expect(booth.state.match?.votes).toEqual({ a: 0, b: 1, voters: 1 });
    await runMatches(clock, booth);
    expect(booth.of("reveal")[0]).toMatchObject({ winner: "b", decidedBy: "crowd" });
  });

  it("ends the vote at the booth's own tap", async () => {
    const { arena, booth, matchId } = await toVote();
    const voteAt = booth.phases.at(-1)!.now;
    arena.command({ type: "vote", deviceId: DEVICE, matchId, side: "b" });
    await new Promise((resolve) => setImmediate(resolve));
    const reveal = booth.phases.find((p) => p.phase === "reveal")!;
    expect(reveal.now).toBe(voteAt);
    expect(booth.of("reveal")[0]).toMatchObject({ winner: "b", decidedBy: "crowd" });
  });

  it("runs the full countdown after a vote that is not the booth's", async () => {
    const { arena, clock, booth, matchId } = await toVote();
    const voteAt = booth.phases.at(-1)!.now;
    arena.command({ type: "vote", deviceId: other(1), matchId, side: "b" }, REMOTE);
    await runUntil(clock, () => booth.state.phase === "reveal");
    expect(booth.phases.at(-1)!.now - voteAt).toBe(ARENA_TIMINGS.voteMs);
  });

  it("refuses votes outside the vote phase and for another match", async () => {
    const { arena, clock } = await setup({ replays: [A_WINS] });
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    const matchId = booth.state.match!.matchId;
    expect(arena.command({ type: "vote", deviceId: other(1), matchId, side: "a" })).toMatchObject({ ok: false, error: "not-voting" });
    await runUntil(clock, () => booth.state.phase === "vote");
    expect(arena.command({ type: "vote", deviceId: other(2), matchId: "m-other", side: "a" })).toMatchObject({ ok: false, error: "not-voting" });
  });

  it("skips the vote when a side did not finish, and the finished side wins", async () => {
    const replay = syntheticReplay("b-dnf", "A pelican riding a bicycle", { modelId: "glm-5.3", raw: 0.5 }, { modelId: "qwen3-5-9b", dnf: true });
    const { arena, clock } = await setup({ replays: [replay] });
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    await runMatches(clock, booth);
    expect(phaseNames(booth)).toEqual(["draw", "judge", "reveal", "gallery", "pick"]);
    expect(booth.of("draw.status").filter((e) => e.side === "b").at(-1)?.status).toBe("dnf");
    expect(booth.of("judge.result").map((e) => e.side)).toEqual(["a"]);
    expect(booth.of("reveal")[0]).toMatchObject({ winner: "a", decidedBy: "judge", b: { dnf: true } });
  });

  it("shows nothing in the gallery when neither side finished", async () => {
    const replay = syntheticReplay("both-dnf", "A pelican riding a bicycle", { modelId: "glm-5.3", dnf: true }, { modelId: "qwen3-5-9b", dnf: true });
    const { arena, clock } = await setup({ replays: [replay] });
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    await runMatches(clock, booth);
    expect(phaseNames(booth)).toEqual(["draw", "judge", "reveal", "gallery", "pick"]);
    expect(booth.of("judge.result")).toEqual([]);
    expect(booth.of("gallery.add")).toEqual([]);
  });
});

describe("attract mode", () => {
  it("starts an attract match after 30 s with no input while a screen watches", async () => {
    const { arena, clock } = await setup();
    const booth = watch(arena);
    const start = clock.now();
    await runUntil(clock, () => booth.of("match.start").length > 0);
    const [match] = booth.of("match.start");
    expect(match).toMatchObject({ attract: true, ticket: null, source: "replay" });
    expect(booth.phases[0].now - start).toBe(ARENA_TIMINGS.attractIdleMs);
  });

  it("waits while no screen is connected", async () => {
    const { arena, clock } = await setup();
    await clock.advance(ARENA_TIMINGS.attractIdleMs * 3);
    expect(arena.snapshot().match).toBeNull();
    expect(arena.clients).toEqual({ screens: 0 });
  });

  it("stops when the last screen leaves", async () => {
    const { arena, clock } = await setup();
    const booth = watch(arena);
    await clock.advance(ARENA_TIMINGS.attractIdleMs / 2);
    booth.unsubscribe();
    await clock.advance(ARENA_TIMINGS.attractIdleMs * 2);
    expect(arena.snapshot().match).toBeNull();
  });

  it("loops with a short rest while nobody plays", async () => {
    const { arena, clock } = await setup();
    const booth = watch(arena);
    await runMatches(clock, booth, 2);
    const starts = booth.phases.filter((p) => p.phase === "draw");
    const picks = booth.phases.filter((p) => p.phase === "pick");
    expect(starts.length).toBeGreaterThanOrEqual(2);
    expect(starts[1].now - picks[0].now).toBe(ARENA_TIMINGS.attractRestMs);
    expect(booth.of("match.start").every((m) => m.attract)).toBe(true);
  });

  it("gives the picker the full idle time after a player's match", async () => {
    const { arena, clock } = await setup({ replays: [A_WINS] });
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    await runMatches(clock, booth);
    const pickAt = booth.phases.at(-1)!.now;
    await runUntil(clock, () => booth.of("match.start").length === 2);
    expect(booth.phases.at(-1)!.now - pickAt).toBe(ARENA_TIMINGS.attractIdleMs);
  });

  it("a tap stops an attract match, cancels its streams, and opens the picker", async () => {
    const fake = fakeClient({ draw: () => ({ hang: true }) });
    const { arena, clock } = await setup({ client: fake.client, mode: "live", modeReason: null });
    const booth = watch(arena);
    await runUntil(clock, () => booth.of("match.start").length === 1);
    await clock.advance(2_000);
    const draws = fake.requests.filter((r) => r.kind === "draw");
    expect(draws).toHaveLength(2);
    expect(draws.some((r) => r.signal?.aborted)).toBe(false);

    expect(arena.command({ type: "wake", deviceId: DEVICE })).toEqual({ ok: true, result: "interrupted" });
    expect(booth.state.phase).toBe("pick");
    expect(booth.state.match).toBeNull();
    expect(draws.every((r) => r.signal?.aborted)).toBe(true);
    const count = booth.events.length;
    await clock.advance(10_000);
    // Nothing from the cancelled match reaches the screen afterwards.
    expect(booth.events.slice(count).filter((e) => e.type !== "heartbeat")).toEqual([]);
  });

  it("a pick during an attract match replaces it at once", async () => {
    const { arena, clock } = await setup();
    const booth = watch(arena);
    await runUntil(clock, () => booth.state.phase === "draw");
    const attractId = booth.state.match!.matchId;
    const result = arena.command({ type: "pick", deviceId: DEVICE, cardId: "fox-headphones" });
    expect(result).toMatchObject({ ok: true, result: "started" });
    expect(booth.state.match).toMatchObject({ attract: false, prompt: "A fox wearing headphones" });
    expect(booth.state.match!.matchId).not.toBe(attractId);
    expect(booth.state.queue).toEqual([]);
  });

  it("a wake outside an attract match only restarts the idle timer", async () => {
    const { arena, clock } = await setup();
    const booth = watch(arena);
    await clock.advance(ARENA_TIMINGS.attractIdleMs - 1_000);
    expect(arena.command({ type: "wake", deviceId: DEVICE })).toEqual({ ok: true, result: "awake" });
    await clock.advance(ARENA_TIMINGS.attractIdleMs - 1_000);
    expect(booth.of("match.start")).toEqual([]);
    await runUntil(clock, () => booth.of("match.start").length === 1);
  });
});

describe("queue", () => {
  it("queues a pick while a match runs and plays it next", async () => {
    const { arena, clock } = await setup({ replays: [A_WINS] });
    const booth = watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    const queued = arena.command({ type: "pick", deviceId: other(1), cardId: "fox-headphones" });
    expect(queued).toMatchObject({ ok: true, result: "queued", position: 1 });
    expect(booth.state.queue).toEqual([{ id: queued.ok && "ticket" in queued ? queued.ticket : "", prompt: "A fox wearing headphones", kind: "card" }]);
    await runMatches(clock, booth);
    const starts = booth.of("match.start");
    expect(starts).toHaveLength(2);
    expect(starts[1].ticket).toBe(queued.ok && "ticket" in queued ? queued.ticket : null);
    expect(booth.state.queue).toEqual([]);
    // The next match starts right after the gallery, with no pick phase in between.
    expect(phaseNames(booth).slice(0, 6)).toEqual(["draw", "judge", "vote", "reveal", "gallery", "draw"]);
  });

  it("keeps one prompt per device: a second pick replaces the first in place", async () => {
    const { arena, clock } = await setup({ replays: [A_WINS] });
    watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    const first = arena.command({ type: "pick", deviceId: other(1), cardId: "fox-headphones" });
    arena.command({ type: "pick", deviceId: other(2), cardId: "bear-canoe" });
    await clock.advance(ARENA_RULES.commandIntervalMs);
    const second = arena.command({ type: "remix", deviceId: other(1), subjectId: "robot", twistId: "kite" });
    expect(second).toMatchObject({ ok: true, result: "queued", position: 1 });
    expect(second.ok && "ticket" in second && first.ok && "ticket" in first && second.ticket === first.ticket).toBe(true);
    expect(arena.snapshot().queue.map((q) => q.prompt)).toEqual(["A robot flying a kite", "A bear fishing from a canoe"]);
  });

  it(`holds ${ARENA_RULES.queueMax} prompts`, async () => {
    const { arena } = await setup({ replays: [A_WINS] });
    watch(arena);
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    for (let i = 1; i <= ARENA_RULES.queueMax; i++) {
      expect(arena.command({ type: "pick", deviceId: other(i), cardId: "fox-headphones" })).toMatchObject({ result: "queued", position: i });
    }
    expect(arena.command({ type: "pick", deviceId: other(99), cardId: "fox-headphones" })).toMatchObject({ ok: false, error: "queue-full" });
  });

  it("refuses an unknown card or remix", async () => {
    const { arena } = await setup();
    expect(arena.command({ type: "pick", deviceId: DEVICE, cardId: "nope" })).toMatchObject({ ok: false, error: "unknown-prompt" });
    expect(arena.command({ type: "remix", deviceId: other(1), subjectId: "robot", twistId: "nope" })).toMatchObject({ ok: false, error: "unknown-prompt" });
  });
});

describe("operator commands and limits", () => {
  it("need the admin flag", async () => {
    const { arena } = await setup();
    for (const command of [
      { type: "custom", deviceId: DEVICE, prompt: "A whale" },
      { type: "skip", deviceId: DEVICE },
      { type: "setMode", deviceId: DEVICE, mode: "replay" },
    ] as const) {
      expect(arena.command(command)).toMatchObject({ ok: false, error: "unauthorized" });
    }
  });

  it("run a custom prompt, cleaned and cut to the limit", async () => {
    const fake = fakeClient({ draw: () => ({ content: DRAWING }) });
    const { arena } = await setup({ client: fake.client, mode: "live", modeReason: null });
    const booth = watch(arena);
    const long = `  A robot\u0000 painting\n\n a sunset ${"over the sea ".repeat(20)}`;
    expect(arena.command({ type: "custom", deviceId: DEVICE, prompt: long }, { admin: true })).toMatchObject({ result: "started" });
    const prompt = booth.state.match!.prompt;
    expect(prompt.startsWith("A robot painting a sunset over the sea")).toBe(true);
    expect([...prompt].length).toBeLessThanOrEqual(ARENA_RULES.customPromptMaxChars);
    expect(prompt).not.toMatch(/\s{2}|\u0000/);
    expect(arena.command({ type: "custom", deviceId: other(1), prompt: " \n\t " }, { admin: true })).toMatchObject({ ok: false, error: "invalid" });
  });

  it("skip ends the match and moves to the next prompt in line", async () => {
    const { arena, clock } = await setup({ replays: [A_WINS] });
    const booth = watch(arena);
    expect(arena.command({ type: "skip", deviceId: "operator-1" }, { admin: true })).toMatchObject({ ok: false, error: "nothing-to-skip" });
    arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" });
    const queued = arena.command({ type: "pick", deviceId: other(1), cardId: "fox-headphones" });
    await clock.advance(1_000);
    expect(arena.command({ type: "skip", deviceId: "operator-2" }, { admin: true })).toEqual({ ok: true, result: "skipped" });
    expect(booth.of("match.start")).toHaveLength(2);
    expect(booth.state.match?.ticket).toBe(queued.ok && "ticket" in queued ? queued.ticket : "");
  });

  it("setMode switches modes; live needs a key", async () => {
    const { arena } = await setup();
    const booth = watch(arena);
    expect(arena.command({ type: "setMode", deviceId: DEVICE, mode: "live" }, { admin: true })).toMatchObject({ ok: false, error: "no-key" });
    const fake = fakeClient({ draw: () => ({ content: DRAWING }) });
    const live = await setup({ client: fake.client, mode: "replay", modeReason: "demo-mode" });
    const liveBooth = watch(live.arena);
    expect(live.arena.command({ type: "setMode", deviceId: DEVICE, mode: "live" }, { admin: true })).toEqual({ ok: true, result: "mode-set" });
    expect(liveBooth.state.mode).toBe("live");
    live.arena.command({ type: "pick", deviceId: other(1), cardId: "fox-headphones" });
    expect(liveBooth.state.match?.source).toBe("live");
    expect(booth.state.mode).toBe("replay");
  });

  it("allows one command per second per device, but never limits wake", async () => {
    const { arena, clock } = await setup({ replays: [A_WINS] });
    watch(arena);
    expect(arena.command({ type: "wake", deviceId: DEVICE })).toMatchObject({ ok: true });
    expect(arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" })).toMatchObject({ result: "started" });
    expect(arena.command({ type: "pick", deviceId: DEVICE, cardId: "fox-headphones" })).toMatchObject({ ok: false, error: "rate-limited" });
    expect(arena.command({ type: "wake", deviceId: DEVICE })).toMatchObject({ ok: true });
    expect(arena.command({ type: "pick", deviceId: other(1), cardId: "fox-headphones" })).toMatchObject({ result: "queued" });
    await clock.advance(ARENA_RULES.commandIntervalMs);
    expect(arena.command({ type: "pick", deviceId: DEVICE, cardId: "fox-headphones" })).toMatchObject({ result: "queued" });
  });

  it("does not limit operator commands, which already need the token", async () => {
    const { arena } = await setup({ replays: [A_WINS] });
    watch(arena);
    expect(arena.command({ type: "pick", deviceId: DEVICE, cardId: "pelican-bicycle" })).toMatchObject({ result: "started" });
    expect(arena.command({ type: "setMode", deviceId: DEVICE, mode: "replay" }, { admin: true })).toEqual({ ok: true, result: "mode-set" });
    expect(arena.command({ type: "skip", deviceId: DEVICE }, { admin: true })).toEqual({ ok: true, result: "skipped" });
    expect(arena.command({ type: "skip", deviceId: DEVICE }, { admin: true })).toMatchObject({ ok: false, error: "nothing-to-skip" });
    // Without the token they are refused before any limit applies.
    expect(arena.command({ type: "skip", deviceId: DEVICE })).toMatchObject({ ok: false, error: "unauthorized" });
  });
});

describe("cleanCustomPrompt", () => {
  it("removes control characters, collapses spaces, and cuts at a word", () => {
    expect(cleanCustomPrompt("  A\tcat​ on\r\na  mat ")).toBe("A cat on a mat");
    expect(cleanCustomPrompt("\u0000\u0007 ")).toBeNull();
    const cut = cleanCustomPrompt(`${"word ".repeat(40)}end`, 120)!;
    expect(cut.length).toBeLessThanOrEqual(120);
    expect(cut.endsWith("word")).toBe(true);
    // A long word with no space is cut hard, never past the limit.
    expect(cleanCustomPrompt("x".repeat(500), 120)).toHaveLength(120);
    // Emoji are counted as one character each and never split.
    expect([...cleanCustomPrompt("🐙".repeat(130), 120)!]).toHaveLength(120);
  });
});
