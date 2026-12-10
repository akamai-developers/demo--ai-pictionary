import { describe, expect, it } from "vitest";
import { ArenaClient, addSample, galleryKey, type EventSourceLike } from "@/client/arena-client";
import { initialArenaState } from "@/shared/arena-state";
import type { ArenaEvent, ArenaState, GalleryItem, LeaderboardRow, RevealCard, SvgOp } from "@/shared/protocol";

class FakeSource implements EventSourceLike {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {}
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  send(event: ArenaEvent | string) {
    this.readyState = 1;
    this.onmessage?.({ data: typeof event === "string" ? event : JSON.stringify(event) } as MessageEvent);
  }
  fail(closed: boolean) {
    this.readyState = closed ? 2 : 0;
    this.onerror?.({} as Event);
  }
}

/** Timers and frames that run only when told to. */
function harness() {
  let time = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const frames: (() => void)[] = [];
  const sources: FakeSource[] = [];
  const client = new ArenaClient({
    createSource: (url) => {
      const source = new FakeSource(url);
      sources.push(source);
      return source;
    },
    now: () => time,
    frame: (callback) => {
      frames.push(callback);
      return () => {
        const i = frames.indexOf(callback);
        if (i !== -1) frames.splice(i, 1);
      };
    },
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: time + ms, callback });
      return id;
    },
    clearTimer: (handle) => timers.delete(handle as number),
    random: () => 0.5,
    watchdogMs: 35_000,
  });
  return {
    client,
    sources,
    get source() {
      return sources.at(-1)!;
    },
    /** Runs the queued animation frames. */
    paint() {
      for (const callback of frames.splice(0)) callback();
    },
    /** Moves time and fires due timers in order. */
    advance(ms: number) {
      const target = time + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((x, y) => x[1].at - y[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = due[1].at;
        due[1].callback();
      }
      time = target;
    },
    setTime(t: number) {
      time = t;
    },
  };
}

const op = (node: number, parent: number | null, tag = "circle"): SvgOp => ({ kind: "open", node, parent, tag, attrs: {} }) as SvgOp;

function drawingState(): ArenaState {
  return {
    ...initialArenaState({ mode: "replay", eventName: "test" }),
    phase: "draw",
    endsAt: 2_000_000,
    match: {
      matchId: "m1",
      prompt: "A fox",
      source: "replay",
      attract: false,
      ticket: null,
      sides: {
        a: { status: "drawing", ops: [op(0, null, "svg"), op(1, 0)], reasoning: "", telemetry: { ttftMs: 1, firstStrokeMs: 2, elapsedMs: 900, tokens: 40, tokensPerSec: 50 }, judge: null },
        b: { status: "thinking", ops: [], reasoning: "hm", telemetry: { ttftMs: 3, firstStrokeMs: null, elapsedMs: 900, tokens: 10, tokensPerSec: 12 }, judge: null },
      },
      votes: { a: 0, b: 0, voters: 0 },
      reveal: null,
    },
  };
}

describe("ArenaClient", () => {
  it("starts from the server-rendered state and connects as a booth", () => {
    const h = harness();
    const initial = drawingState();
    const client = new ArenaClient({ initial: { state: initial, now: 5_000 }, now: () => 4_000, createSource: (url) => new FakeSource(url) });
    expect(client.getSnapshot().state).toBe(initial);
    expect(client.getSnapshot().offset).toBe(1_000);
    expect(client.getSnapshot().settled).toEqual({ matchId: "m1", a: 2, b: 0, judged: { a: false, b: false }, revealed: false });

    h.client.start();
    expect(h.source.url).toBe("/api/arena/events?role=booth");
    expect(h.client.getSnapshot().connection).toBe("connecting");
  });

  it("keeps the server-rendered snapshot for hydration while events move the live one on", () => {
    const frames: (() => void)[] = [];
    let source: FakeSource | null = null;
    const initial = initialArenaState({ mode: "replay", eventName: "e" });
    const client = new ArenaClient({
      initial: { state: initial, now: 5_000 },
      now: () => 5_000,
      createSource: (url) => (source = new FakeSource(url)),
      frame: (callback) => {
        frames.push(callback);
        return () => undefined;
      },
    });
    const rendered = client.getSnapshot();
    expect(client.getServerSnapshot()).toBe(rendered);

    // The mode changes before a late Suspense boundary hydrates.
    client.start();
    source!.send({ type: "mode", mode: "live" });
    for (const callback of frames.splice(0)) callback();

    expect(client.getSnapshot().state.mode).toBe("live");
    expect(client.getServerSnapshot()).toBe(rendered);
    expect(client.getServerSnapshot().state.mode).toBe("replay");
  });

  it("applies queued events once per frame, with one notification", () => {
    const h = harness();
    let notified = 0;
    h.client.subscribe(() => notified++);
    h.client.start();
    h.source.send({ type: "snapshot", state: initialArenaState({ eventName: "e" }), now: 1_000_500 });
    h.source.send({ type: "match.start", matchId: "m2", prompt: "A cat", source: "live", attract: false, ticket: null });
    h.source.send({ type: "phase", phase: "draw", matchId: "m2", endsAt: 1_045_500, now: 1_000_600 });
    for (let i = 0; i < 30; i++) h.source.send({ type: "draw.op", side: "a", op: op(i, i === 0 ? null : 0) });
    expect(h.client.getSnapshot().state.match).toBeNull();
    const before = notified;
    h.paint();
    expect(notified).toBe(before + 1);
    const snap = h.client.getSnapshot();
    expect(snap.connection).toBe("open");
    expect(snap.state.phase).toBe("draw");
    expect(snap.state.match?.sides.a.ops).toHaveLength(30);
    expect(snap.offset).toBe(600);
    // Ops that arrived as events (not in a snapshot) get their entrance.
    expect(snap.settled).toEqual({ matchId: null, a: 0, b: 0, judged: { a: false, b: false }, revealed: false });
  });

  it("flushes on a timer when frames do not run", () => {
    const h = harness();
    h.client.start();
    h.source.send({ type: "snapshot", state: initialArenaState(), now: 1 });
    h.advance(150);
    expect(h.client.getSnapshot().connection).toBe("open");
  });

  it("marks ops from a snapshot as settled, and keeps state on a bad message", () => {
    const h = harness();
    h.client.start();
    h.source.send({ type: "snapshot", state: drawingState(), now: 1_000_000 });
    h.source.send("not json");
    h.source.send(JSON.stringify({ nope: 1 }));
    h.paint();
    expect(h.client.getSnapshot().settled).toEqual({ matchId: "m1", a: 2, b: 0, judged: { a: false, b: false }, revealed: false });
    expect(h.client.getSnapshot().state.match?.matchId).toBe("m1");
  });

  it("builds a smoothed speed trace per side and resets it for a new match", () => {
    const h = harness();
    h.client.start();
    h.source.send({ type: "snapshot", state: drawingState(), now: 1_000_000 });
    const t = (elapsedMs: number, tokens: number): ArenaEvent => ({ type: "draw.telemetry", side: "a", ttftMs: 100, firstStrokeMs: 200, elapsedMs, tokens, tokensPerSec: 0 });
    h.source.send(t(250, 0));
    h.source.send(t(500, 25));
    h.source.send(t(750, 50));
    h.paint();
    const trace = h.client.getSnapshot().traces;
    expect(trace.matchId).toBe("m1");
    expect(trace.a.samples).toHaveLength(3);
    expect(trace.a.samples[1]).toBeCloseTo(100 * 0.35, 5);
    expect(h.client.getSnapshot().telemetryAt.a).toBe(1_000_000);

    h.source.send({ type: "match.start", matchId: "m2", prompt: "A cat", source: "live", attract: false, ticket: null });
    h.paint();
    expect(h.client.getSnapshot().traces).toMatchObject({ matchId: "m2", a: { samples: [] } });
  });

  it("reconnects with backoff when the server closes the stream", () => {
    const h = harness();
    h.client.start();
    h.source.send({ type: "snapshot", state: initialArenaState(), now: 1 });
    h.paint();
    // The browser is retrying on its own: no new source yet.
    h.source.fail(false);
    expect(h.sources).toHaveLength(1);
    expect(h.client.getSnapshot().connection).toBe("reconnecting");
    // It gave up: reconnect after 1 s, then 2 s.
    h.source.fail(true);
    h.advance(999);
    expect(h.sources).toHaveLength(1);
    h.advance(1);
    expect(h.sources).toHaveLength(2);
    h.source.fail(true);
    h.advance(1_999);
    expect(h.sources).toHaveLength(2);
    h.advance(1);
    expect(h.sources).toHaveLength(3);
    // A snapshot resets the backoff.
    h.source.send({ type: "snapshot", state: initialArenaState(), now: 1 });
    h.source.fail(true);
    h.advance(1_000);
    expect(h.sources).toHaveLength(4);
  });

  it("replaces a connection that goes silent", () => {
    const h = harness();
    h.client.start();
    h.source.send({ type: "snapshot", state: initialArenaState(), now: 1 });
    h.advance(30_000);
    h.source.send({ type: "heartbeat", now: 2 });
    h.advance(30_000);
    expect(h.sources).toHaveLength(1);
    h.advance(10_000);
    expect(h.sources).toHaveLength(2);
    expect(h.sources[0].closed).toBe(true);
  });

  it("keeps each side's drawing as a tree, rebuilt only when that side changes", () => {
    const h = harness();
    h.client.start();
    h.source.send({ type: "snapshot", state: drawingState(), now: 1 });
    h.paint();
    const first = h.client.getSnapshot().drawings;
    expect(first.a?.children).toHaveLength(1);
    expect(first.a?.children[0]).toMatchObject({ kind: "element", entrance: "none" });
    expect(first.b).toBeNull();

    h.source.send({ type: "draw.op", side: "a", op: op(2, 0) });
    h.paint();
    const second = h.client.getSnapshot().drawings;
    expect(second.a).not.toBe(first.a);
    expect(second.a?.children[1]).toMatchObject({ kind: "element", entrance: "stroke" });

    h.source.send({ type: "draw.telemetry", side: "b", ttftMs: 1, firstStrokeMs: null, elapsedMs: 1_200, tokens: 20, tokensPerSec: 5 });
    h.paint();
    expect(h.client.getSnapshot().drawings).toBe(second);
  });

  it("counts each time the picker opens", () => {
    const h = harness();
    h.client.start();
    h.source.send({ type: "snapshot", state: drawingState(), now: 1 });
    h.paint();
    expect(h.client.getSnapshot().picks).toBe(0);
    h.source.send({ type: "phase", phase: "pick", matchId: null, endsAt: null, now: 2 });
    h.source.send({ type: "phase", phase: "pick", matchId: null, endsAt: null, now: 3 });
    h.paint();
    expect(h.client.getSnapshot().picks).toBe(1);
    expect(h.client.getSnapshot().drawings).toEqual({ a: null, b: null });
    h.source.send({ type: "match.start", matchId: "m3", prompt: "A dog", source: "replay", attract: true, ticket: null });
    h.source.send({ type: "phase", phase: "draw", matchId: "m3", endsAt: 9, now: 4 });
    h.source.send({ type: "phase", phase: "pick", matchId: null, endsAt: null, now: 5 });
    h.paint();
    expect(h.client.getSnapshot().picks).toBe(2);
  });

  it("marks a judge result and a reveal from a snapshot as settled, but not ones that arrive as events", () => {
    const judged = drawingState();
    const card = (modelId: string): RevealCard => ({
      modelId,
      name: modelId,
      provider: "P",
      tier: "fast",
      accentColor: "#123456",
      telemetry: { ttftMs: 1, firstStrokeMs: 2, elapsedMs: 3, tokens: 4, tokensPerSec: 5 },
      dnf: false,
    });
    const verdict = { guess: "a fox", confidence: 80, similarity: 0.7, match: true };
    const state: ArenaState = {
      ...judged,
      phase: "reveal",
      match: {
        ...judged.match!,
        sides: { a: { ...judged.match!.sides.a, judge: verdict }, b: judged.match!.sides.b },
        reveal: { a: card("x"), b: card("y"), winner: "a", decidedBy: "judge", shareId: null },
      },
    };
    const h = harness();
    h.client.start();
    h.source.send({ type: "snapshot", state, now: 1_000_000 });
    h.paint();
    expect(h.client.getSnapshot().settled).toMatchObject({ matchId: "m1", judged: { a: true, b: false }, revealed: true });

    // A later judge result for side b is news: it stays unsettled.
    h.source.send({ type: "judge.result", side: "b", ...verdict });
    h.paint();
    expect(h.client.getSnapshot().state.match?.sides.b.judge).toEqual(verdict);
    expect(h.client.getSnapshot().settled.judged).toEqual({ a: true, b: false });
  });

  it("keeps the board as it was before a leaderboard update, until the next snapshot", () => {
    const row = (modelId: string, rank: number, rating: number): LeaderboardRow => ({
      rank,
      modelId,
      name: modelId,
      provider: "P",
      accentColor: "#123456",
      rating,
      wins: 0,
      losses: 0,
      matches: 0,
      avgTtftMs: null,
      avgTokensPerSec: null,
    });
    const before = [row("x", 1, 1510), row("y", 2, 1500)];
    const after = [row("y", 1, 1512), row("x", 2, 1498)];
    const h = harness();
    h.client.start();
    h.source.send({ type: "snapshot", state: { ...drawingState(), leaderboard: before }, now: 1_000_000 });
    h.paint();
    expect(h.client.getSnapshot().boardChange).toBeNull();

    h.source.send({ type: "leaderboard", rows: after });
    h.paint();
    expect(h.client.getSnapshot().boardChange).toEqual({ matchId: "m1", before });
    expect(h.client.getSnapshot().state.leaderboard).toEqual(after);

    h.source.send({ type: "snapshot", state: { ...drawingState(), leaderboard: after }, now: 1_000_100 });
    h.paint();
    expect(h.client.getSnapshot().boardChange).toBeNull();
  });

  it("records a drawing joining the gallery as a landing with a key that is new each time", () => {
    const item: GalleryItem = { matchId: "s1-fox", prompt: "A fox", winner: "b", winnerModelId: "x", winnerName: "X", imageUrl: "/api/matches/s1-fox/b.png", createdAt: 5 };
    const h = harness();
    h.client.start();
    h.source.send({ type: "snapshot", state: { ...drawingState(), gallery: [item] }, now: 1_000_000 });
    h.paint();
    expect(h.client.getSnapshot().landing).toBeNull();

    // A replay moves a seeded drawing to the front with a new time.
    const again = { ...item, createdAt: 9 };
    h.source.send({ type: "gallery.add", item: again });
    h.paint();
    const landing = h.client.getSnapshot().landing;
    expect(landing).toEqual({ key: galleryKey(again), item: again, matchId: "m1" });
    expect(galleryKey(again)).not.toBe(galleryKey(item));
    expect(h.client.getSnapshot().state.gallery).toEqual([again]);
  });

  it("skips an event it cannot apply, keeps the rest of the frame, and asks for a fresh snapshot", () => {
    const h = harness();
    h.client.start();
    h.source.send({ type: "snapshot", state: initialArenaState({ mode: "replay", eventName: "test" }), now: 1_000_000 });
    h.paint();
    const first = h.source;
    // A server newer than this page sends an event the page has never heard of, between two it knows.
    h.source.send({ type: "match.start", matchId: "m2", prompt: "A fox", source: "replay", attract: false, ticket: null });
    h.source.send({ type: "future.event", whatever: 1 } as unknown as ArenaEvent);
    h.source.send({ type: "phase", phase: "draw", matchId: "m2", endsAt: 2_000_000, now: 1_000_100 });
    // And ones that are malformed: no op, a side that does not exist.
    h.source.send({ type: "draw.op", side: "a" } as unknown as ArenaEvent);
    h.source.send({ type: "draw.status", side: "c", status: "drawing" } as unknown as ArenaEvent);
    h.source.send({ type: "draw.status", side: "a", status: "thinking" });
    expect(() => h.paint()).not.toThrow();
    const state = h.client.getSnapshot().state;
    expect(state.phase).toBe("draw");
    expect(state.match?.matchId).toBe("m2");
    expect(state.match?.sides.a.status).toBe("thinking");
    // The unknown event is ignored. The malformed ones cost a reconnect, for a state nothing is missing from.
    expect(first.closed).toBe(true);
    expect(h.client.getSnapshot().connection).toBe("reconnecting");
    h.advance(2_500);
    expect(h.sources).toHaveLength(2);
  });

  it("waits longer each time when the snapshot itself cannot be applied", () => {
    const h = harness();
    h.client.start();
    const delays: number[] = [];
    for (let round = 0; round < 4; round++) {
      const before = h.sources.length;
      // A snapshot that cannot be read: a match with one side missing.
      const state = drawingState();
      (state.match!.sides as { a: unknown }).a = null;
      h.source.send({ type: "snapshot", state, now: 1_000_000 });
      expect(() => h.paint()).not.toThrow();
      let waited = 0;
      while (h.sources.length === before && waited < 60_000) {
        h.advance(250);
        waited += 250;
      }
      delays.push(waited);
    }
    for (let i = 1; i < delays.length; i++) expect(delays[i], delays.join(", ")).toBeGreaterThan(delays[i - 1]);
  });

  it("stops cleanly", () => {
    const h = harness();
    h.client.start();
    h.client.stop();
    expect(h.source.closed).toBe(true);
    h.advance(100_000);
    expect(h.sources).toHaveLength(1);
  });
});

describe("addSample", () => {
  it("ignores readings after the clock stopped but keeps the token count", () => {
    const trace = addSample({ samples: [10], rate: 10, lastTokens: 100, lastElapsedMs: 5_000 }, { ttftMs: 1, firstStrokeMs: 1, elapsedMs: 5_000, tokens: 95, tokensPerSec: 20 });
    expect(trace.samples).toEqual([10]);
    expect(trace.lastTokens).toBe(95);
  });

  it("never goes negative when an estimate is corrected down", () => {
    const trace = addSample({ samples: [10], rate: 10, lastTokens: 100, lastElapsedMs: 5_000 }, { ttftMs: 1, firstStrokeMs: 1, elapsedMs: 5_250, tokens: 90, tokensPerSec: 20 });
    expect(trace.rate).toBeCloseTo(6.5, 5);
  });
});
