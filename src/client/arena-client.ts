/**
 * The arena as a client sees it: one EventSource, folded with the shared
 * reducer (src/shared/arena-state.ts) into state React can subscribe to.
 *
 * - Events are queued and applied once per animation frame. A model can
 *   send dozens of shapes in one burst; that is one render, not dozens.
 * - Every (re)connect starts with a snapshot, so resync is automatic.
 *   EventSource retries on its own after a network error. If it gives up
 *   (the server answered with an error), this reconnects with backoff. If
 *   nothing arrives for `watchdogMs`, heartbeats included, the connection is
 *   stalled and is replaced.
 * - `offset` is the server clock minus the local clock, from the `now` on
 *   snapshot, phase, and heartbeat events. Countdowns use it.
 * - Ops that came in a snapshot were on screen before this client joined:
 *   `settled` counts them, so the drawing shows them without an entrance.
 *
 * No DOM access at import time, and every browser API is injectable, so
 * the store runs in unit tests.
 */

import { applyEvent, initialArenaState } from "@/shared/arena-state";
import type { ArenaEvent, ArenaState, GalleryItem, LeaderboardRow, Side, Telemetry } from "@/shared/protocol";
import { DrawingTree, type DrawElement } from "./drawing-tree";

export type Connection = "connecting" | "open" | "reconnecting";

/**
 * What was already on screen when the last snapshot arrived. Those parts
 * show without an entrance: drawn shapes do not draw again, a guess does
 * not type out again.
 */
export interface Settled {
  readonly matchId: string | null;
  /** Ops per side. */
  readonly a: number;
  readonly b: number;
  /** Judge results per side. */
  readonly judged: { readonly a: boolean; readonly b: boolean };
  readonly revealed: boolean;
}

/** The leaderboard just before its last update, so the tower can show who moved. */
export interface BoardChange {
  /** The match on stage when the update arrived. */
  readonly matchId: string | null;
  readonly before: readonly LeaderboardRow[];
}

/** A drawing that just joined the gallery. The booth flies it from its bay to the film strip. */
export interface Landing {
  /** `galleryKey(item)`: new each time a drawing joins, even one already in the strip. */
  readonly key: string;
  readonly item: GalleryItem;
  readonly matchId: string | null;
}

/** Key of a gallery item on screen. A replay moves a seeded drawing to the front with a new time, so it gets a new key. */
export function galleryKey(item: GalleryItem): string {
  return `${item.matchId}:${item.createdAt}`;
}

/** Live speed of one side: tokens per second between telemetry events, smoothed. */
export interface SideTrace {
  readonly samples: readonly number[];
  readonly rate: number;
  readonly lastTokens: number;
  readonly lastElapsedMs: number;
}

export interface ClientSnapshot {
  readonly state: ArenaState;
  /** Server clock minus local clock, in ms. Server time now is `Date.now() + offset`. */
  readonly offset: number;
  readonly connection: Connection;
  /** Speed traces for the sparklines, for the current match. */
  readonly traces: { readonly matchId: string | null; readonly a: SideTrace; readonly b: SideTrace };
  /** What was already on screen when the last snapshot arrived. It shows without an entrance. */
  readonly settled: Settled;
  /** Set by a leaderboard update (not a snapshot). */
  readonly boardChange: BoardChange | null;
  /** Set when a drawing joins the gallery (not by a snapshot). */
  readonly landing: Landing | null;
  /** Local time each side's last telemetry arrived in this match (0 before), to run its timer smoothly in between. */
  readonly telemetryAt: { readonly a: number; readonly b: number };
  /** Each side's drawing as a tree for the renderer. A new object only when that drawing changed. */
  readonly drawings: { readonly a: DrawElement | null; readonly b: DrawElement | null };
  /** How many times this client has seen the arena open the picker. The picker starts fresh each time. */
  readonly picks: number;
}

/** What the server rendered into the page, so the first paint is already right. */
export interface InitialArena {
  state: ArenaState;
  /** Server clock when the state was read. */
  now: number;
}

/** The parts of EventSource this store uses. */
export interface EventSourceLike {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  close(): void;
}

export interface ArenaClientOptions {
  url?: string;
  initial?: InitialArena | null;
  createSource?: (url: string) => EventSourceLike;
  /** Local wall clock. */
  now?: () => number;
  /** Runs `callback` before the next paint, returns a cancel function. */
  frame?: (callback: () => void) => () => void;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  random?: () => number;
  /** Replace a connection that has been silent this long. Two heartbeats plus a margin. */
  watchdogMs?: number;
}

/** EventSource.CLOSED. */
const CLOSED = 2;
const TRACE_MAX = 240;
const TRACE_SMOOTHING = 0.35;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 15_000;
/** If frames are not running (a hidden tab), flush this often anyway. */
const FLUSH_FALLBACK_MS = 100;
/** Two resyncs less than this apart count as in a row, and the second waits longer. */
const RESYNC_ROW_MS = 60_000;

const EMPTY_TRACE: SideTrace = { samples: [], rate: 0, lastTokens: 0, lastElapsedMs: 0 };

function defaultFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame !== "function") {
    const timer = setTimeout(callback, 16);
    return () => clearTimeout(timer);
  }
  const id = requestAnimationFrame(callback);
  return () => cancelAnimationFrame(id);
}

function settledOf(state: ArenaState): Settled {
  const match = state.match;
  return {
    matchId: match?.matchId ?? null,
    a: match?.sides.a.ops.length ?? 0,
    b: match?.sides.b.ops.length ?? 0,
    judged: { a: match?.sides.a.judge != null, b: match?.sides.b.judge != null },
    revealed: match?.reveal != null,
  };
}

/** Adds one telemetry reading to a side's trace. */
export function addSample(trace: SideTrace, telemetry: Telemetry): SideTrace {
  const dt = telemetry.elapsedMs - trace.lastElapsedMs;
  // The clock stops when the drawing completes; later readings only fix the token count.
  if (dt <= 0) return { ...trace, lastTokens: telemetry.tokens };
  const instant = (Math.max(0, telemetry.tokens - trace.lastTokens) * 1000) / dt;
  const rate = trace.samples.length === 0 ? instant : trace.rate + (instant - trace.rate) * TRACE_SMOOTHING;
  const samples = trace.samples.length >= TRACE_MAX ? [...trace.samples.slice(1), rate] : [...trace.samples, rate];
  return { samples, rate, lastTokens: telemetry.tokens, lastElapsedMs: telemetry.elapsedMs };
}

export class ArenaClient {
  private snapshot: ClientSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly url: string;
  private readonly createSource: (url: string) => EventSourceLike;
  private readonly now: () => number;
  private readonly frame: (callback: () => void) => () => void;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly random: () => number;
  private readonly watchdogMs: number;

  private queue: { event: ArenaEvent; at: number }[] = [];
  private cancelFlush: (() => void) | null = null;
  private source: EventSourceLike | null = null;
  private started = false;
  private everOpen = false;
  private attempts = 0;
  private lastMessageAt = 0;
  private retryTimer: unknown = null;
  private watchdogTimer: unknown = null;
  private readonly trees = { a: new DrawingTree(), b: new DrawingTree() };
  private readonly serverSnapshot: ClientSnapshot;

  constructor(options: ArenaClientOptions = {}) {
    this.url = options.url ?? "/api/arena/events?role=booth";
    this.createSource = options.createSource ?? ((url) => new EventSource(url));
    this.now = options.now ?? (() => Date.now());
    this.frame = options.frame ?? defaultFrame;
    this.setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.random = options.random ?? Math.random;
    this.watchdogMs = options.watchdogMs ?? 35_000;

    const initial = options.initial ?? null;
    const state = initial?.state ?? initialArenaState();
    const settled = settledOf(state);
    this.snapshot = {
      state,
      offset: initial ? initial.now - this.now() : 0,
      connection: "connecting",
      traces: { matchId: state.match?.matchId ?? null, a: EMPTY_TRACE, b: EMPTY_TRACE },
      settled,
      boardChange: null,
      landing: null,
      telemetryAt: { a: 0, b: 0 },
      drawings: this.drawingsFor(state, settled, { a: null, b: null }),
      picks: 0,
    };
    this.serverSnapshot = this.snapshot;
  }

  getSnapshot = (): ClientSnapshot => this.snapshot;

  /**
   * The snapshot built from `initial`, which is what the server rendered.
   * React hydrates from it (useSyncExternalStore's getServerSnapshot). A part
   * of the page that hydrates late, in its own Suspense boundary, would
   * otherwise hydrate with newer state than its server HTML and fail (React
   * error 418).
   */
  getServerSnapshot = (): ClientSnapshot => this.serverSnapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Server clock time now, by this client's estimate. */
  serverNow(): number {
    return this.now() + this.snapshot.offset;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.open();
  }

  stop(): void {
    this.started = false;
    this.source?.close();
    this.source = null;
    if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
    if (this.watchdogTimer !== null) this.clearTimer(this.watchdogTimer);
    this.retryTimer = null;
    this.watchdogTimer = null;
    this.cancelFlush?.();
    this.cancelFlush = null;
    this.queue = [];
  }

  private open(): void {
    if (!this.started) return;
    this.source?.close();
    this.retryTimer = null;
    let source: EventSourceLike;
    try {
      source = this.createSource(this.url);
    } catch {
      this.reconnectLater();
      return;
    }
    this.source = source;
    this.lastMessageAt = this.now();
    this.setConnection(this.everOpen ? "reconnecting" : "connecting");
    this.armWatchdog();

    source.onopen = () => {
      if (source !== this.source) return;
      this.lastMessageAt = this.now();
    };
    source.onmessage = (message) => {
      if (source !== this.source) return;
      const at = this.now();
      this.lastMessageAt = at;
      let event: ArenaEvent;
      try {
        event = JSON.parse(String(message.data)) as ArenaEvent;
      } catch {
        return;
      }
      if (!event || typeof event !== "object" || typeof event.type !== "string") return;
      if (event.type === "snapshot") {
        this.everOpen = true;
        this.attempts = 0;
      }
      this.queue.push({ event, at });
      this.scheduleFlush();
    };
    source.onerror = () => {
      if (source !== this.source) return;
      // CONNECTING means the browser is already retrying on its own.
      if (source.readyState === CLOSED) this.reconnectLater();
      else this.setConnection("reconnecting");
    };
  }

  private reconnectLater(): void {
    if (!this.started || this.retryTimer !== null) return;
    this.source?.close();
    this.source = null;
    this.setConnection("reconnecting");
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** this.attempts) * (0.75 + this.random() * 0.5);
    this.attempts += 1;
    this.retryTimer = this.setTimer(() => this.open(), delay);
  }

  /** Resyncs in a row: each within RESYNC_ROW_MS of the one before. */
  private resyncs = 0;
  private lastResyncAt = -Infinity;

  private armWatchdog(): void {
    if (this.watchdogTimer !== null) this.clearTimer(this.watchdogTimer);
    const check = () => {
      this.watchdogTimer = null;
      if (!this.started) return;
      if (this.source && this.now() - this.lastMessageAt >= this.watchdogMs) {
        // A stalled connection does not always error. Replace it.
        this.open();
        return;
      }
      this.watchdogTimer = this.setTimer(check, Math.min(5_000, this.watchdogMs));
    };
    this.watchdogTimer = this.setTimer(check, Math.min(5_000, this.watchdogMs));
  }

  private scheduleFlush(): void {
    if (this.cancelFlush) return;
    let done = false;
    let cancelFrame: () => void = () => undefined;
    let fallback: unknown = null;
    const cancel = () => {
      done = true;
      cancelFrame();
      if (fallback !== null) this.clearTimer(fallback);
    };
    const run = () => {
      if (done) return;
      cancel();
      this.cancelFlush = null;
      this.flush();
    };
    this.cancelFlush = cancel;
    cancelFrame = this.frame(run);
    if (!done) fallback = this.setTimer(run, FLUSH_FALLBACK_MS);
  }

  /** Applies every queued event. Public for tests. */
  flush(): void {
    if (this.queue.length === 0) return;
    const queued = this.queue;
    this.queue = [];
    let { state, offset, traces, settled, boardChange, landing, telemetryAt, picks } = this.snapshot;
    let connection = this.snapshot.connection;

    // An event that cannot be applied is skipped, and a fresh snapshot is asked for after the loop.
    // One bad event must not take the rest of its frame with it, or leave the screen on a state
    // that no later event repairs: the booth runs unattended.
    let bad = false;
    for (const { event, at } of queued) {
      const before = state;
      // Everything this event changes, so a failure halfway through it leaves no trace.
      const kept = { offset, traces, settled, boardChange, landing, telemetryAt, picks, connection };
      try {
        state = applyEvent(state, event);
        if (!state || typeof state !== "object") throw new Error("no state");
        if (state.phase === "pick" && before.phase !== "pick") picks += 1;
        switch (event.type) {
          case "snapshot":
            offset = event.now - at;
            settled = settledOf(state);
            // Whatever changed while this client was away is not news.
            boardChange = null;
            landing = null;
            connection = "open";
            break;
          case "leaderboard":
            boardChange = { matchId: state.match?.matchId ?? null, before: before.leaderboard };
            break;
          case "gallery.add":
            landing = { key: galleryKey(event.item), item: event.item, matchId: state.match?.matchId ?? null };
            break;
          case "phase":
          case "heartbeat":
            offset = event.now - at;
            break;
          case "draw.op":
            // The tree skips an op it cannot read. The state would still hold it, out of step with the server's.
            if (!event.op || typeof event.op !== "object") throw new Error("not an op");
            break;
          case "draw.telemetry": {
            const side: Side = event.side;
            if (side !== "a" && side !== "b") throw new Error("no such side");
            const matchId = state.match?.matchId ?? null;
            if (traces.matchId !== matchId) traces = { matchId, a: EMPTY_TRACE, b: EMPTY_TRACE };
            traces = { ...traces, [side]: addSample(traces[side], event) };
            telemetryAt = { ...telemetryAt, [side]: at };
            break;
          }
          default:
            break;
        }
        const matchId = state.match?.matchId ?? null;
        if (traces.matchId !== matchId) {
          traces = { matchId, a: EMPTY_TRACE, b: EMPTY_TRACE };
          telemetryAt = { a: 0, b: 0 };
        }
      } catch {
        state = before;
        ({ offset, traces, settled, boardChange, landing, telemetryAt, picks, connection } = kept);
        bad = true;
      }
    }
    let drawings = this.snapshot.drawings;
    try {
      drawings = this.drawingsFor(state, settled, this.snapshot.drawings);
    } catch {
      bad = true;
    }
    this.snapshot = { state, offset, connection, traces, settled, boardChange, landing, telemetryAt, drawings, picks };
    this.notify();
    if (bad) {
      // Each one within a minute of the last waits longer. A bad event that keeps coming (a page
      // older than its server) must not have every screen opening a new stream every two
      // seconds.
      const now = this.now();
      this.resyncs = now - this.lastResyncAt < RESYNC_ROW_MS ? this.resyncs + 1 : 1;
      this.lastResyncAt = now;
      this.attempts = Math.max(this.attempts, this.resyncs);
      this.reconnectLater();
    }
  }

  /** Brings both drawing trees up to date. Keeps the old object when nothing changed. */
  private drawingsFor(state: ArenaState, settled: Settled, previous: ClientSnapshot["drawings"]): ClientSnapshot["drawings"] {
    const match = state.match;
    const tree = (side: Side) => {
      if (!match) return null;
      const already = settled.matchId === match.matchId ? settled[side] : 0;
      return this.trees[side].update(`${match.matchId}-${side}`, match.sides[side].ops, already);
    };
    const a = tree("a");
    const b = tree("b");
    return a === previous.a && b === previous.b ? previous : { a, b };
  }

  private setConnection(connection: Connection): void {
    if (this.snapshot.connection === connection) return;
    this.snapshot = { ...this.snapshot, connection };
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
