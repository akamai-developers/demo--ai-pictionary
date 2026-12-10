/**
 * The arena: one match at a time, owned by the server.
 *
 * The arena holds the match state machine and every timer. The booth
 * screen, `watch:arena`, and tests are views of it: each subscribes to the
 * same event stream and sends commands. Phases:
 *
 *   pick -> draw -> judge -> vote -> reveal -> gallery -> pick
 *
 * - pick: waits for a prompt. With a screen watching, no input, and an
 *   empty queue, attract mode starts a match on its own.
 * - draw: both sides stream at once, until both are done or the draw cap.
 * - judge: the vision model guesses each drawing. Lasts at least
 *   `judgeMinMs` so the bubbles can play.
 * - vote: the crowd votes. Skipped when a side did not finish, because the
 *   other side wins whatever the votes say.
 * - reveal: the names flip. Live matches are stored and the leaderboard
 *   updates here, never earlier, so nothing names a model before the reveal.
 * - gallery: the winning drawing joins the film strip. Then the next queued
 *   prompt, or pick.
 *
 * All time comes from the injected Clock, so tests run a whole match in
 * milliseconds on a ManualClock.
 */

import { ARENA_RULES, ARENA_TIMINGS, type ArenaTimings } from "@config/arena";
import { getModel, rankedModels } from "@config/models";
import { getCard, randomPrompt, remixPrompt } from "@config/prompts";
import { galleryItems, leaderboardRows } from "@/server/board";
import { sleep, systemClock, type Clock, type TimerHandle } from "@/server/clock";
import { describeError, listModelIds, type InferenceClient } from "@/server/inference/client";
import type { ReplayFile } from "@/server/replay/format";
import { DEFAULT_PNG_SIZE, rasterize as defaultRasterize } from "@/server/svg/raster";
import { blindRedactor } from "@/server/svg/redact";
import type { ArenaStore } from "@/server/store";
import { finalWinner, judgeWinner, type FinalResult, type SideScore } from "@/server/winner";
import { applyEvent, initialArenaState } from "@/shared/arena-state";
import {
  OPERATOR_COMMANDS,
  SIDES,
  type ArenaCommand,
  type ArenaEvent,
  type ArenaMode,
  type ArenaState,
  type ClientRole,
  type CommandError,
  type CommandResult,
  type GalleryItem,
  type JudgeResult,
  type LeaderboardRow,
  type MatchRecord,
  type Phase,
  type PromptKind,
  type RevealCard,
  type Side,
} from "@/shared/protocol";
import { shiftedBoard } from "./dev";
import { newMatchId, newTicket, seedMatchId } from "./ids";
import { RECORDING_LIBRARY, seedEvent } from "./seed";
import {
  LiveSource,
  ReplaySource,
  usableReplays,
  type DrawnSide,
  type MatchPlan,
  type MatchSource,
  type PromptRequest,
  type Rasterizer,
} from "./sources";

/**
 * Why the arena is in its mode. `no-key` and `demo-mode` come from the
 * environment. `operator` is the operator panel. `failure` means a live
 * match failed: the arena probes the API and goes live again when it answers.
 */
export type ModeReason = "no-key" | "demo-mode" | "operator" | "failure" | null;

export interface ArenaOptions {
  eventName: string;
  visionModelId: string;
  /** Starting mode, from the environment. */
  mode: ArenaMode;
  modeReason: ModeReason;
  /** Null without an API key: replay only. */
  client: InferenceClient | null;
  /** Null when the database could not be opened: nothing is stored. */
  store: ArenaStore | null;
  replays: readonly ReplayFile[];
  /** Operators can opt into unattended matches. By default only confirmed prompts play. */
  autoPlay?: boolean;
  clock?: Clock;
  random?: () => number;
  rasterize?: Rasterizer;
  timings?: Partial<ArenaTimings>;
  log?: (message: string) => void;
  /**
   * Starting live: ask GET /models once at start, and start in replay when
   * it fails, so the first match is not the one that finds out. Default true.
   */
  probeOnStart?: boolean;
}

/** Gets every event, the first one a snapshot. `data` is the event as JSON, made once for all listeners. */
export type ArenaListener = (event: ArenaEvent, data: string) => void;

interface Subscriber {
  role: ClientRole;
  listener: ArenaListener;
  unsubscribe: () => void;
}

/**
 * Who sent a command over HTTP. A call made inside this process (tests,
 * dev scenes, scripts) passes none: it is trusted and counted under no
 * address.
 */
export interface Sender {
  /** What per-address limits count the client under (src/server/peer.ts). */
  address: string;
  /** The booth's own browser, or an operator with the token. */
  trusted: boolean;
  /** Whether a `wake` from this client may stop an attract match. */
  wake: boolean;
}

export interface CommandOptions {
  /** The request may use operator commands. */
  admin?: boolean;
  sender?: Sender;
}

/** Who opens an event stream over HTTP. Left out for a listener inside this process. */
export interface StreamClient {
  address: string;
  /** This machine's own browser: not counted against an address, and it has streams kept for it. */
  local: boolean;
}

interface RunningMatch {
  id: string;
  request: PromptRequest;
  source: MatchSource;
  plan: NonNullable<ReturnType<MatchSource["plan"]>>;
  controller: AbortController;
  votes: Map<string, Side>;
  /** The votes counted, kept up to date so a vote costs the same however many came before. */
  tally: { a: number; b: number };
  /** New voters per address, for the per-address limit. */
  votersByAddress: Map<string, number>;
  voting: boolean;
  closeVote: () => void;
  voteClosed: Promise<void>;
}

interface QueueEntry {
  request: PromptRequest & { ticket: string; deviceId: string };
  /** The address that asked, for the per-address limit. Null for a trusted or in-process request. */
  address: string | null;
}

export interface ArenaClients {
  /** Booth screens and watchers. Attract mode runs only while there is at least one. */
  screens: number;
}

function ok(result: "voted" | "awake" | "interrupted" | "skipped" | "mode-set"): CommandResult {
  return { ok: true, result };
}

function fail(error: CommandError, message: string): CommandResult {
  return { ok: false, error, message };
}

/**
 * Operator custom prompts: control and format characters become spaces,
 * whitespace collapses, and the text is cut to the limit at a word when it
 * can be. Null when nothing is left.
 */
export function cleanCustomPrompt(text: string, maxChars: number = ARENA_RULES.customPromptMaxChars): string | null {
  const clean = text
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return null;
  const chars = [...clean];
  if (chars.length <= maxChars) return clean;
  const cut = chars.slice(0, maxChars).join("");
  const space = cut.lastIndexOf(" ");
  return (space > maxChars / 2 ? cut.slice(0, space) : cut).trim();
}

function tally(match: Pick<RunningMatch, "votes" | "tally">): { a: number; b: number; voters: number } {
  return { a: match.tally.a, b: match.tally.b, voters: match.votes.size };
}

function revealCard({ model, result }: DrawnSide): RevealCard {
  return {
    modelId: model.id,
    name: model.name,
    provider: model.provider,
    tier: model.tier,
    ...(model.parameterSize ? { parameterSize: model.parameterSize } : {}),
    accentColor: model.accentColor,
    telemetry: result.telemetry,
    dnf: result.status === "dnf",
  };
}

function sideScore({ result }: DrawnSide, judge: JudgeResult | null): SideScore {
  return {
    dnf: result.status === "dnf",
    similarity: judge?.similarity ?? null,
    confidence: judge?.confidence ?? null,
    elapsedMs: result.telemetry.elapsedMs,
  };
}

export class Arena {
  readonly eventName: string;
  /** Resolves when start-up (first-launch seeding, loading the board) is done. */
  readonly ready: Promise<void>;

  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly timings: ArenaTimings;
  private readonly rasterize: Rasterizer;
  private readonly log: (message: string) => void;
  private readonly client: InferenceClient | null;
  private readonly store: ArenaStore | null;
  private readonly live: LiveSource | null;
  private readonly replay: ReplaySource | null;
  private readonly replayFiles: readonly ReplayFile[];
  private readonly redact = blindRedactor();
  private readonly probeOnStart: boolean;
  private readonly autoPlay: boolean;

  private state: ArenaState;
  private readonly subscribers = new Map<number, Subscriber>();
  private nextSubscriber = 1;
  private screens = 0;
  /** Event streams open per address, for the per-address limit. Local and in-process listeners are not in it. */
  private readonly streamsByAddress = new Map<string, number>();
  /** Streams held by this machine's own browser. */
  private localStreams = 0;
  /** Clock times of the live matches started in the last minute. */
  private liveStarts: number[] = [];
  /** When each address was last told it is at its limit, so the log says it once a minute. */
  private readonly limitLogged = new Map<string, number>();
  /** The last match could not start because of the live limit, with no recording to play instead. */
  private heldByLimit = false;
  /** Tries the line again after the live limit held it. */
  private retryTimer: TimerHandle | null = null;

  private current: RunningMatch | null = null;
  private queue: QueueEntry[] = [];
  /** Last input from anyone, or the end of the last player's match. Attract waits for this to be old. */
  private idleSince: number;
  private modeReason: ModeReason;
  private readonly lastCommand = new Map<string, number>();
  /** Recordings with a seeded copy in this event's store, so a replay can show its PNG in the gallery. */
  private readonly recordingIds = new Map<string, string>();

  /** A dev scene changed the leaderboard without storing anything. The next scene puts the real one back. */
  private devBoard = false;
  private pickTimer: TimerHandle | null = null;
  private heartbeatTimer: TimerHandle | null = null;
  private probeTimer: TimerHandle | null = null;
  private started = false;
  private stopped = false;
  private resolveReady: () => void = () => undefined;

  constructor(options: ArenaOptions) {
    this.eventName = options.eventName;
    this.clock = options.clock ?? systemClock;
    this.random = options.random ?? Math.random;
    this.timings = { ...ARENA_TIMINGS, ...options.timings };
    this.rasterize = options.rasterize ?? defaultRasterize;
    this.log = options.log ?? ((message) => console.log(`[arena] ${message}`));
    this.client = options.client;
    this.store = options.store;
    this.probeOnStart = options.probeOnStart ?? true;
    this.autoPlay = options.autoPlay ?? false;

    const { usable, skipped } = usableReplays(options.replays);
    for (const id of skipped) this.log(`Skipped recording ${id}: its models are not two different drawing models in the catalog.`);
    this.replayFiles = usable;
    this.replay = usable.length > 0 ? new ReplaySource(usable, this.random) : null;
    this.live = options.client
      ? new LiveSource({
          client: options.client,
          judgeModelId: options.visionModelId,
          random: this.random,
          rasterize: this.rasterize,
          log: this.log,
          retryMinMs: this.timings.retryMinMs,
        })
      : null;

    let mode = options.mode;
    let reason = options.modeReason;
    if (mode === "live" && !this.live) {
      mode = "replay";
      reason = "no-key";
    }
    if (mode === "replay" && !this.replay && this.live) {
      this.log("No recorded matches to play. Running live.");
      mode = "live";
      reason = null;
    }
    if (!this.live && !this.replay) this.log("No API key and no recorded matches: the arena cannot run matches.");
    this.modeReason = reason;
    this.idleSince = this.clock.now();
    this.state = initialArenaState({
      mode,
      eventName: this.eventName,
      replayPrompts: this.replay?.prompts ?? [],
      leaderboard: leaderboardRows(new Map()),
    });
    this.ready = new Promise((resolve) => (this.resolveReady = resolve));
  }

  /**
   * Seeds an empty event from the recordings, loads the leaderboard and the
   * gallery, and starts the heartbeat. Safe to call more than once.
   */
  start(): Promise<void> {
    if (this.started) return this.ready;
    this.started = true;
    if (this.probeOnStart) void this.checkLiveAtStart();
    void (async () => {
      try {
        await this.prepareBoard();
      } catch (error) {
        this.log(`Could not load the board: ${describeError(error)}`);
      }
      if (this.stopped) return this.resolveReady();
      this.heartbeatTimer = this.clock.setTimeout(() => this.heartbeat(), this.timings.heartbeatMs);
      // Clients that joined before the board was ready get it now.
      this.broadcastSnapshot();
      this.scheduleAttract();
      this.resolveReady();
    })();
    return this.ready;
  }

  /** Cancels the match and every timer, and drops every subscriber. */
  stop(): void {
    this.stopped = true;
    this.abortCurrent();
    this.clearPickTimer();
    for (const timer of [this.heartbeatTimer, this.probeTimer, this.retryTimer]) if (timer !== null) this.clock.clearTimeout(timer);
    this.heartbeatTimer = null;
    this.probeTimer = null;
    this.retryTimer = null;
    this.subscribers.clear();
    this.streamsByAddress.clear();
    this.localStreams = 0;
    this.screens = 0;
    this.resolveReady();
  }

  get mode(): ArenaMode {
    return this.state.mode;
  }

  get phase(): Phase {
    return this.state.phase;
  }

  get clients(): ArenaClients {
    return { screens: this.screens };
  }

  /** The current state, the same one a new subscriber's snapshot carries. */
  snapshot(): ArenaState {
    return this.state;
  }

  /** The arena's clock time, to send with a snapshot. */
  now(): number {
    return this.clock.now();
  }

  /** The recordings this arena can play. */
  get recordings(): readonly ReplayFile[] {
    return this.replayFiles;
  }

  /**
   * Dev scenes only (src/server/arena/dev.ts): plays this recording at once
   * in place of any match, with an empty queue. Returns the match id, or
   * null when it cannot start.
   */
  devPlay(replay: ReplayFile, options: { attract?: boolean; countdown?: boolean } = {}): string | null {
    const a = getModel(replay.sides.a.modelId);
    const b = getModel(replay.sides.b.modelId);
    if (!a || !b || !this.replay || this.stopped) return null;
    this.abortCurrent();
    this.devRestoreBoard();
    this.queue = [];
    this.emitQueue();
    const attract = options.attract ?? false;
    const request: PromptRequest = {
      prompt: replay.prompt,
      kind: attract ? "attract" : "card",
      attract,
      ticket: attract ? null : newTicket(),
      deviceId: null,
    };
    const plan: MatchPlan = { prompt: replay.prompt, models: { a, b }, replay };
    return this.startMatch(request, { source: this.replay, plan }, options.countdown ? this.timings.countdownMs : 0)?.id ?? null;
  }

  /** Dev scenes only: switches the mode as the operator would. False when it cannot (live needs a key). */
  devSetMode(mode: ArenaMode): boolean {
    return this.operatorMode(mode).ok;
  }

  /** Dev scenes only: ends any match, empties the queue, and opens the picker. */
  devReset(): void {
    if (this.stopped) return;
    this.abortCurrent();
    this.devRestoreBoard();
    this.queue = [];
    this.emitQueue();
    this.enterPick();
  }

  /**
   * Dev scenes only: sends the leaderboard update a live match would send
   * for the revealed match, so rank changes show in replay mode. Nothing
   * is stored. False when there is no reveal.
   */
  devShiftBoard(): boolean {
    const reveal = this.state.match?.reveal;
    if (!reveal || this.stopped) return false;
    this.devBoard = true;
    this.emit({ type: "leaderboard", rows: shiftedBoard(this.state.leaderboard, reveal) });
    return true;
  }

  private devRestoreBoard(): void {
    if (!this.devBoard) return;
    this.devBoard = false;
    const rows = this.loadLeaderboard();
    if (rows) this.emit({ type: "leaderboard", rows });
  }

  /**
   * False when this client may not open another event stream.
   *
   * - `ARENA_RULES.maxClients` streams in all. Each can hold a backlog of
   *   unsent events, so the cap bounds the server's memory.
   * - `perAddressMax` from one address, so one laptop cannot take them all.
   * - This machine's own browser is not counted against an address and has
   *   `localStreams` more kept for it: whatever the network does, the booth
   *   screen can reconnect.
   */
  canSubscribe(client?: StreamClient): boolean {
    if (this.stopped) return false;
    if (client?.local && this.localStreams < ARENA_RULES.localStreams) return true;
    // The streams kept for this machine do not use up the shared ones.
    const shared = this.subscribers.size - Math.min(this.localStreams, ARENA_RULES.localStreams);
    if (shared >= ARENA_RULES.maxClients) return false;
    if (client && !client.local && (this.streamsByAddress.get(client.address) ?? 0) >= ARENA_RULES.perAddressMax) {
      this.logLimit(client.address, `${ARENA_RULES.perAddressMax} event streams`, "perAddressMax");
      return false;
    }
    return true;
  }

  /** Says once a minute per address and limit that it is reached, and what to do if the address is shared. */
  private logLimit(address: string, what: string, rule: string): void {
    const now = this.clock.now();
    const key = `${rule} ${address}`;
    const last = this.limitLogged.get(key);
    if (last !== undefined && now >= last && now - last < 60_000) return;
    if (this.limitLogged.size >= 1_000) this.limitLogged.clear();
    this.limitLogged.set(key, now);
    this.log(
      `${address} is at the limit of ${what} for one address. In Docker every request comes from one address: if that is the booth itself, raise ${rule} in config/arena.ts.`,
    );
  }

  /**
   * Adds a listener. It gets a snapshot first, then every event. Returns
   * the function that removes it. `client` says who is listening when the
   * stream came over HTTP; check `canSubscribe(client)` first.
   */
  subscribe(role: ClientRole, listener: ArenaListener, client?: StreamClient): () => void {
    const id = this.nextSubscriber++;
    const snapshot: ArenaEvent = { type: "snapshot", state: this.state, now: this.clock.now() };
    listener(snapshot, JSON.stringify(snapshot));
    let active = true;
    // Read once: what is counted now is what is given back later, whatever becomes of the object.
    const local = client?.local === true;
    const address = client && !local ? client.address : null;
    if (local) this.localStreams += 1;
    else if (address !== null) this.streamsByAddress.set(address, (this.streamsByAddress.get(address) ?? 0) + 1);
    const unsubscribe = () => {
      if (!active) return;
      active = false;
      this.subscribers.delete(id);
      if (this.stopped) return;
      if (local) this.localStreams -= 1;
      else if (address !== null) {
        const left = (this.streamsByAddress.get(address) ?? 1) - 1;
        if (left > 0) this.streamsByAddress.set(address, left);
        else this.streamsByAddress.delete(address);
      }
      this.screens -= 1;
      if (this.screens === 0) this.clearPickTimer();
    };
    this.subscribers.set(id, { role, listener, unsubscribe });
    this.screens += 1;
    if (this.screens === 1) this.scheduleAttract();
    return unsubscribe;
  }

  /**
   * Runs one command. `admin` says whether the request may use operator
   * commands; `sender` says who sent it when it came over HTTP
   * (src/server/arena/commands.ts decides both). Never throws.
   */
  command(command: ArenaCommand, options: CommandOptions = {}): CommandResult {
    if (this.stopped) return fail("unavailable", "The arena is stopped.");
    if (OPERATOR_COMMANDS.includes(command.type) && !options.admin) {
      return fail("unauthorized", "Operator commands need the admin token.");
    }
    // No sender: a call from inside this process, which is trusted.
    const sender = options.sender ?? null;
    const now = this.clock.now();
    // `wake` is the touch that opens the picker; the card tap right after it must not be refused.
    // Operator commands already passed the token check, and an operator may press two buttons in a second.
    if (command.type !== "wake" && !OPERATOR_COMMANDS.includes(command.type)) {
      const last = this.lastCommand.get(command.deviceId);
      // `now >= last`: a clock that stepped back (NTP, a resumed VM) must not lock a device out until it catches up.
      if (last !== undefined && now >= last && now - last < ARENA_RULES.commandIntervalMs) {
        return fail("rate-limited", "One command per second.");
      }
      // Delete first so the map stays in time order, oldest first. Pruning then stops at the first fresh entry.
      this.lastCommand.delete(command.deviceId);
      this.lastCommand.set(command.deviceId, now);
      // Device ids are made by clients. A flood of new ones must not grow this map without bound;
      // an entry older than the interval no longer limits anything.
      if (this.lastCommand.size > ARENA_RULES.rateLimitEntriesMax) this.forgetCommands(now, ARENA_RULES.commandIntervalMs);
      // Still over: every entry is fresh, or the clock stands still (a dev scene). Drop the oldest. The size holds either way.
      for (const deviceId of this.lastCommand.keys()) {
        if (this.lastCommand.size <= ARENA_RULES.rateLimitEntriesMax) break;
        this.lastCommand.delete(deviceId);
      }
    }
    this.idleSince = Math.max(this.idleSince, now);

    switch (command.type) {
      case "pick": {
        const card = getCard(command.cardId);
        return card ? this.requestPrompt(command.deviceId, card.text, "card", sender) : fail("unknown-prompt", "No such card.");
      }
      case "remix": {
        const text = remixPrompt(command.subjectId, command.twistId);
        return text ? this.requestPrompt(command.deviceId, text, "remix", sender) : fail("unknown-prompt", "No such subject or twist.");
      }
      case "custom": {
        const text = cleanCustomPrompt(command.prompt);
        return text ? this.requestPrompt(command.deviceId, text, "custom", sender) : fail("invalid", "The prompt is empty.");
      }
      case "vote":
        return this.vote(command.deviceId, command.matchId, command.side, sender);
      case "wake":
        // From a client that may not wake the booth, a wake is a tap like any other: fine, and nothing happens.
        return sender && !sender.wake ? ok("awake") : this.wake();
      case "skip":
        return this.skip();
      case "setMode":
        return this.operatorMode(command.mode);
    }
  }

  // Commands

  private requestPrompt(deviceId: string, prompt: string, kind: PromptKind, sender: Sender | null): CommandResult {
    if (!this.live && !this.replay) return fail("unavailable", "No API key and no recorded matches.");
    const trusted = sender ? sender.trusted : true;
    const current = this.current;
    // A player's prompt never waits behind an attract match.
    if (!current || current.request.attract) {
      if (current) this.abortCurrent();
      const ticket = newTicket();
      const match = this.startMatch({ prompt, kind, attract: false, ticket, deviceId });
      return match ? { ok: true, result: "started", ticket, matchId: match.id } : fail("unavailable", "Could not start a match.");
    }
    const index = this.queue.findIndex((entry) => entry.request.deviceId === deviceId);
    if (index !== -1) {
      // One prompt in line per device: a new pick replaces it in place.
      const entry = this.queue[index];
      entry.request = { ...entry.request, prompt, kind };
      this.emitQueue();
      return { ok: true, result: "queued", ticket: entry.request.ticket, position: index + 1 };
    }
    // One place more for the booth itself: a line filled from the network cannot shut out its own touch screen.
    if (this.queue.length >= ARENA_RULES.queueMax + (sender && trusted ? 1 : 0)) {
      return fail("queue-full", "The line is full. Try again after this match.");
    }
    // Device ids are made by clients, so "one prompt per device" alone lets one laptop fill the line.
    const address = sender && !trusted ? sender.address : null;
    if (address !== null && this.queue.filter((entry) => entry.address === address).length >= ARENA_RULES.queuePerAddress) {
      this.logLimit(address, `${ARENA_RULES.queuePerAddress} prompts in line`, "queuePerAddress");
      return fail("queue-full", "This network already has prompts in line. Try again after this match.");
    }
    const ticket = newTicket();
    this.queue.push({ request: { prompt, kind, attract: false, ticket, deviceId }, address });
    this.emitQueue();
    return { ok: true, result: "queued", ticket, position: this.queue.length };
  }

  private vote(deviceId: string, matchId: string, side: Side, sender: Sender | null): CommandResult {
    const match = this.current;
    if (!match || !match.voting || match.id !== matchId) return fail("not-voting", "Voting is closed.");
    const trusted = sender ? sender.trusted : true;
    const previous = match.votes.get(deviceId);
    if (previous === undefined) {
      // A new voter. Device ids are made by clients, so the count per match and per address is bounded:
      // no more voters than there can be clients, and no more from one address than it can hold streams.
      // The booth's own tap always has room, like its event stream.
      if (match.votes.size >= ARENA_RULES.maxClients + (trusted ? ARENA_RULES.localStreams : 0)) return fail("rate-limited", "This vote is full.");
      if (sender && !trusted) {
        const from = match.votersByAddress.get(sender.address) ?? 0;
        if (from >= ARENA_RULES.perAddressMax) {
          this.logLimit(sender.address, `${ARENA_RULES.perAddressMax} voters in one match`, "perAddressMax");
          return fail("rate-limited", "Too many votes from this network.");
        }
        match.votersByAddress.set(sender.address, from + 1);
      }
    } else {
      if (previous === side) return ok("voted");
      match.tally[previous] -= 1;
    }
    match.votes.set(deviceId, side);
    match.tally[side] += 1;
    this.emit({ type: "vote.tally", ...tally(match) });
    // The booth's tap is the whole crowd, so it ends the vote. Only the booth's: a vote from
    // anywhere else must not end the vote the moment it opens.
    if (trusted) match.closeVote();
    return ok("voted");
  }

  private wake(): CommandResult {
    if (this.current?.request.attract) {
      this.abortCurrent();
      this.enterPick();
      return ok("interrupted");
    }
    if (!this.current) this.scheduleAttract();
    return ok("awake");
  }

  private skip(): CommandResult {
    if (!this.current) return fail("nothing-to-skip", "No match is running.");
    this.abortCurrent();
    this.startNext();
    return ok("skipped");
  }

  private operatorMode(mode: ArenaMode): CommandResult {
    if (mode === "live" && !this.live) return fail("no-key", "Live mode needs AKAMAI_API_KEY.");
    if (mode === "replay" && !this.replay) return fail("unavailable", "There are no recorded matches.");
    this.setMode(mode, mode === "replay" ? "operator" : null);
    return ok("mode-set");
  }

  // Match flow

  private sourceFor(): MatchSource | null {
    if (this.state.mode === "live" && this.live) return this.live;
    return this.replay ?? this.live;
  }

  private startMatch(request: PromptRequest, forced?: { source: MatchSource; plan: MatchPlan }, countdownMs = this.timings.countdownMs): RunningMatch | null {
    this.clearPickTimer();
    if (this.stopped) return null;
    let source = forced?.source ?? this.sourceFor();
    this.heldByLimit = false;
    if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (!forced && source === this.live && !this.allowLiveStart()) {
      // Too many live matches in a minute. Whatever started them, the key's rate limit comes first.
      this.logLiveLimit();
      source = this.replay;
      this.heldByLimit = source === null;
    }
    let plan = forced?.plan ?? source?.plan(request) ?? null;
    if (!forced && !plan && source === this.live && this.replay) {
      source = this.replay;
      plan = source.plan(request);
    }
    if (!source || !plan) {
      this.log("Could not plan a match.");
      this.current = null;
      this.setPhase("pick", null, null);
      return null;
    }
    let closeVote = () => undefined as void;
    const voteClosed = new Promise<void>((resolve) => (closeVote = resolve));
    const match: RunningMatch = {
      id: newMatchId(),
      request,
      source,
      plan,
      controller: new AbortController(),
      votes: new Map(),
      tally: { a: 0, b: 0 },
      votersByAddress: new Map(),
      voting: false,
      closeVote,
      voteClosed,
    };
    this.current = match;
    this.emit({
      type: "match.start",
      matchId: match.id,
      prompt: plan.prompt,
      source: source.kind,
      attract: request.attract,
      ticket: request.ticket,
    });
    void this.runMatch(match, countdownMs).catch((error: unknown) => this.recover(match, error));
    return match;
  }

  /**
   * Counts a live match about to start, or says no when
   * `liveStartsPerMinute` already started in the last minute. Phase timers
   * pace normal play far below that. This holds when something else does
   * not: an operator skipping in a loop, a countdown set to zero.
   */
  private allowLiveStart(): boolean {
    const now = this.clock.now();
    this.liveStarts = this.liveStarts.filter((at) => at <= now && now - at < 60_000);
    if (this.liveStarts.length >= ARENA_RULES.liveStartsPerMinute) return false;
    this.liveStarts.push(now);
    return true;
  }

  /** Once a minute: a loop that hits the limit hundreds of times says so once. */
  private logLiveLimit(): void {
    const now = this.clock.now();
    const last = this.limitLogged.get("liveStartsPerMinute");
    if (last !== undefined && now >= last && now - last < 60_000) return;
    this.limitLogged.set("liveStartsPerMinute", now);
    this.log(
      `More than ${ARENA_RULES.liveStartsPerMinute} live matches started in a minute. Until that passes, a match ${this.replay ? "plays a recording" : "waits"}.`,
    );
  }

  private isCurrent(match: RunningMatch): boolean {
    return this.current === match && !match.controller.signal.aborted && !this.stopped;
  }

  /** Events of one match. Dropped once the match is no longer the current one. */
  private emitFor(match: RunningMatch, event: ArenaEvent): void {
    if (this.isCurrent(match)) this.emit(event);
  }

  private async runMatch(match: RunningMatch, countdownMs: number): Promise<void> {
    const { signal } = match.controller;
    const { clock, timings, redact } = this;

    if (countdownMs > 0) {
      this.setPhase("countdown", match.id, clock.now() + countdownMs);
      await sleep(clock, countdownMs, signal);
      if (!this.isCurrent(match)) return;
    }
    const deadline = clock.now() + timings.drawCapMs;
    this.setPhase("draw", match.id, deadline);
    const onApiDown = (reason: string) => this.liveTrouble(match, reason);
    const outcome = await match.source.draw(match.plan, {
      matchId: match.id,
      clock,
      deadline,
      signal,
      redact,
      emit: (event) => this.emitFor(match, event),
      canFallBack: match.source.kind === "live" && this.replay !== null,
      onApiDown,
    });
    if (!this.isCurrent(match)) return;
    if (!outcome.ok) return this.fallBack(match, outcome.reason);
    const { sides } = outcome;
    const dnf = { a: sides.a.result.status === "dnf", b: sides.b.result.status === "dnf" };

    // Judge
    const judgeStart = clock.now();
    this.setPhase("judge", match.id, judgeStart + timings.judgeMinMs);
    const gallery = match.source.kind === "live" ? this.renderPngs(sides) : Promise.resolve({ a: null, b: null });
    const judged = dnf.a && dnf.b ? { a: null, b: null } : await match.source.judge(match.plan, sides, { clock, signal, redact, onApiDown });
    if (!this.isCurrent(match)) return;
    for (const side of SIDES) {
      const result = judged[side];
      if (result) this.emit({ type: "judge.result", side, ...result });
    }
    await sleep(clock, judgeStart + timings.judgeMinMs - clock.now(), signal);
    if (!this.isCurrent(match)) return;

    // Vote. When a side did not finish, the other wins whatever the votes say.
    if (!dnf.a && !dnf.b) {
      this.setPhase("vote", match.id, clock.now() + timings.voteMs);
      match.voting = true;
      await Promise.race([sleep(clock, timings.voteMs, signal), match.voteClosed]);
      match.voting = false;
      if (!this.isCurrent(match)) return;
    }

    // Reveal
    const votes = tally(match);
    const judgePick = judgeWinner(sideScore(sides.a, judged.a), sideScore(sides.b, judged.b));
    const final = finalWinner(judgePick, votes, dnf);
    const pngs = await gallery;
    if (!this.isCurrent(match)) return;
    const stored = this.record(match, sides, judged, votes, judgePick, final, pngs);
    this.setPhase("reveal", match.id, clock.now() + timings.revealMs);
    this.emit({
      type: "reveal",
      a: revealCard(sides.a),
      b: revealCard(sides.b),
      winner: final.winner,
      decidedBy: final.decidedBy,
      shareId: stored.shareId,
    });
    if (stored.leaderboard) this.emit({ type: "leaderboard", rows: stored.leaderboard });
    await sleep(clock, timings.revealMs, signal);
    if (!this.isCurrent(match)) return;

    // Gallery
    this.setPhase("gallery", match.id, clock.now() + timings.galleryMs);
    if (stored.item) this.emit({ type: "gallery.add", item: stored.item });
    await sleep(clock, timings.galleryMs, signal);
    if (!this.isCurrent(match)) return;
    this.finishMatch(match);
  }

  /** Gallery PNGs for a live match, rendered while the judge works. */
  private async renderPngs(sides: Record<Side, DrawnSide>): Promise<Record<Side, Buffer | null>> {
    const render = async (side: Side) => {
      const { result } = sides[side];
      if (result.status !== "done") return null;
      try {
        return await this.rasterize(result.svg, { width: DEFAULT_PNG_SIZE });
      } catch (error) {
        this.log(`Side ${side}: could not render the gallery PNG (${describeError(error)}).`);
        return null;
      }
    };
    const [a, b] = await Promise.all([render("a"), render("b")]);
    return { a, b };
  }

  /**
   * Stores a live match and returns the new leaderboard, the gallery item,
   * and the stored id to share. A replay match is not stored; its gallery
   * item and share id point at the seeded copy of the recording, when the
   * event has one.
   */
  private record(
    match: RunningMatch,
    sides: Record<Side, DrawnSide>,
    judged: Record<Side, JudgeResult | null>,
    votes: { a: number; b: number; voters: number },
    judgePick: Side,
    final: FinalResult,
    pngs: Record<Side, Buffer | null>,
  ): { leaderboard: LeaderboardRow[] | null; item: GalleryItem | null; shareId: string | null } {
    const none = { leaderboard: null, item: null, shareId: null };
    const bothDnf = sides.a.result.status === "dnf" && sides.b.result.status === "dnf";
    const winner = final.winner;
    const now = this.clock.now();

    if (match.source.kind === "replay") {
      const replay = match.plan.replay;
      if (bothDnf || !replay) return none;
      const recordingId = this.recordingIds.get(replay.id);
      if (!recordingId) return none;
      const [item] = galleryItems([{ matchId: recordingId, createdAt: now, prompt: replay.prompt, winner, winnerModelId: sides[winner].model.id }]);
      return { leaderboard: null, item, shareId: this.replayShareId(match.id, recordingId, votes, final, now) };
    }

    if (!this.store) return none;
    const record: MatchRecord = {
      id: match.id,
      createdAt: now,
      eventName: this.eventName,
      source: "live",
      prompt: match.plan.prompt,
      promptKind: match.request.kind,
      attract: match.request.attract,
      a: { modelId: sides.a.model.id, svg: sides.a.result.svg, dnf: sides.a.result.status === "dnf", judge: judged.a, telemetry: sides.a.result.telemetry },
      b: { modelId: sides.b.model.id, svg: sides.b.result.svg, dnf: sides.b.result.status === "dnf", judge: judged.b, telemetry: sides.b.result.telemetry },
      votes,
      judgeWinner: judgePick,
      winner,
      decidedBy: final.decidedBy,
    };
    const images: Partial<Record<Side, Buffer>> = {};
    if (pngs.a) images.a = pngs.a;
    if (pngs.b) images.b = pngs.b;
    try {
      this.store.insertMatch(record, images);
    } catch (error) {
      this.log(`Could not store match ${match.id}: ${describeError(error)}`);
      return none;
    }
    const leaderboard = this.loadLeaderboard();
    if (bothDnf) return { leaderboard, item: null, shareId: null };
    // A stored match with a drawing missing would look broken: give out its id only when every finished side has its PNG.
    const shareId = SIDES.every((side) => sides[side].result.status !== "done" || pngs[side]) ? match.id : null;
    if (!pngs[winner]) return { leaderboard, item: null, shareId };
    const [item] = galleryItems([
      { matchId: match.id, createdAt: now, prompt: record.prompt, winner, winnerModelId: sides[winner].model.id },
    ]);
    return { leaderboard, item, shareId };
  }

  /**
   * Where a replay match can be found afterwards. With no votes it ended as
   * its recording did, so it links to the recording's stored copy. When the
   * crowd voted, its own result is kept as a replay play (votes and winner
   * only; the match itself is not stored) and the link shows that result.
   */
  private replayShareId(
    matchId: string,
    recordingId: string,
    votes: { a: number; b: number; voters: number },
    final: FinalResult,
    now: number,
  ): string | null {
    const store = this.store;
    if (!store) return null;
    try {
      const recording = store.getMatch(recordingId);
      if (!recording) return null;
      if (votes.voters === 0 && recording.winner === final.winner && recording.decidedBy === final.decidedBy) return recordingId;
      store.insertPlay({ id: matchId, createdAt: now, eventName: this.eventName, recordingId, votes, winner: final.winner, decidedBy: final.decidedBy });
      return matchId;
    } catch (error) {
      this.log(`Could not keep the result of replay match ${matchId}: ${describeError(error)}`);
      return null;
    }
  }

  private finishMatch(match: RunningMatch): void {
    if (this.current !== match) return;
    this.current = null;
    // After a player's match, the picker gets the full idle time before attract.
    if (!match.request.attract) this.idleSince = Math.max(this.idleSince, this.clock.now());
    this.startNext();
  }

  private startNext(): void {
    const next = this.queue.shift();
    if (!next) return this.enterPick();
    if (this.startMatch(next.request)) return this.emitQueue();
    if (!this.heldByLimit) return this.emitQueue();
    // The live limit held it and there is no recording to play instead. It keeps its place, and the
    // line is tried again when the oldest of the last starts is a minute old.
    this.queue.unshift(next);
    const oldest = this.liveStarts[0] ?? this.clock.now();
    const wait = Math.min(60_000, Math.max(1_000, oldest + 60_000 - this.clock.now()));
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null;
      if (!this.current && !this.stopped && this.queue.length > 0) this.startNext();
    }, wait);
  }

  private enterPick(): void {
    this.current = null;
    this.setPhase("pick", null, null);
    this.scheduleAttract();
  }

  private abortCurrent(): RunningMatch | null {
    const match = this.current;
    if (!match) return null;
    this.current = null;
    match.controller.abort();
    match.closeVote();
    return match;
  }

  /**
   * A live call failed in a way that says the API is down, after the match
   * was already on screen. The match finishes with what it has (a drawing
   * cut short, a "No guess"); the next one plays a recording, and the probe
   * brings live back.
   */
  private liveTrouble(match: RunningMatch, reason: string): void {
    if (!this.isCurrent(match) || this.state.mode !== "live" || !this.replay) return;
    this.log(`The live API looks down: ${reason}. The next match plays a recording.`);
    this.setMode("replay", "failure");
  }

  /** The live API failed before the drawings started. Play the same request from a recording. */
  private fallBack(match: RunningMatch, reason: string): void {
    this.log(`Live match ${match.id} failed: ${reason}. Playing a recorded match instead.`);
    this.abortCurrent();
    this.setMode("replay", "failure");
    this.startMatch(match.request, undefined, 0);
  }

  /** A bug must not stop the booth. Log it and move on to the next match. */
  private recover(match: RunningMatch, error: unknown): void {
    this.log(`Match ${match.id} stopped on an error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    if (this.current !== match) return;
    this.abortCurrent();
    this.startNext();
  }

  // Mode, attract, heartbeat

  private setMode(mode: ArenaMode, reason: ModeReason): void {
    this.modeReason = reason;
    if (this.probeTimer !== null) this.clock.clearTimeout(this.probeTimer);
    this.probeTimer = null;
    if (mode === "replay" && reason === "failure" && this.client) this.scheduleProbe();
    if (this.state.mode !== mode) {
      this.log(`Mode is ${mode}${reason ? ` (${reason})` : ""}.`);
      this.emit({ type: "mode", mode });
    }
  }

  /** Starting live: one GET /models. When it fails, play recordings and probe until the API answers. */
  private async checkLiveAtStart(): Promise<void> {
    const client = this.client;
    if (!client || this.state.mode !== "live" || !this.replay) return;
    try {
      await listModelIds(client, AbortSignal.timeout(this.timings.probeTimeoutMs));
    } catch (error) {
      // Leave a mode someone chose in the meantime alone.
      if (this.stopped || this.state.mode !== "live" || this.modeReason !== null) return;
      this.log(`The live API did not answer at start (${describeError(error)}). Playing recorded matches until it does.`);
      this.setMode("replay", "failure");
    }
  }

  private scheduleProbe(): void {
    this.probeTimer = this.clock.setTimeout(() => void this.probe(), this.timings.liveProbeMs);
  }

  /** In replay after a failure: ask GET /models. When it answers, the next match is live. */
  private async probe(): Promise<void> {
    this.probeTimer = null;
    const client = this.client;
    if (this.stopped || this.modeReason !== "failure" || !client) return;
    try {
      await listModelIds(client, AbortSignal.timeout(this.timings.probeTimeoutMs));
      if (this.stopped || this.modeReason !== "failure") return;
      this.log("The live API answered. The next match is live.");
      this.setMode("live", null);
    } catch (error) {
      if (this.stopped || this.modeReason !== "failure") return;
      this.log(`The live API is still down (${describeError(error)}).`);
      this.scheduleProbe();
    }
  }

  private clearPickTimer(): void {
    if (this.pickTimer !== null) this.clock.clearTimeout(this.pickTimer);
    this.pickTimer = null;
  }

  /**
   * In pick, with a screen watching and an empty queue: start an attract
   * match once nobody has touched anything for `attractIdleMs`, and never
   * sooner than `attractRestMs` from now. While nobody plays, attract
   * matches loop with that short rest between them.
   */
  private scheduleAttract(): void {
    this.clearPickTimer();
    if (!this.autoPlay || !this.started || this.stopped || this.current || this.queue.length > 0 || this.screens === 0) return;
    if (!this.live && !this.replay) return;
    const now = this.clock.now();
    // `Math.min`: after the clock steps back, the idle time counts from now, not from a time still to come.
    const at = Math.max(Math.min(this.idleSince, now) + this.timings.attractIdleMs, now + this.timings.attractRestMs);
    this.pickTimer = this.clock.setTimeout(() => {
      this.pickTimer = null;
      if (this.current || this.queue.length > 0 || this.screens === 0 || this.stopped) return;
      this.startMatch({ prompt: randomPrompt(this.random), kind: "attract", attract: true, ticket: null, deviceId: null });
    }, at - now);
  }

  private heartbeat(): void {
    this.heartbeatTimer = null;
    if (this.stopped) return;
    const now = this.clock.now();
    this.emit({ type: "heartbeat", now });
    // Forget rate-limit entries nobody needs: the booth runs all day.
    this.forgetCommands(now, 60_000);
    this.heartbeatTimer = this.clock.setTimeout(() => this.heartbeat(), this.timings.heartbeatMs);
  }

  /** Drops rate-limit entries at least this old. The map is in time order, so this stops at the first newer one. */
  private forgetCommands(now: number, olderThanMs: number): void {
    for (const [deviceId, at] of this.lastCommand) {
      // An entry from after `now` (the clock stepped back) is dropped too, or pruning would stop at it.
      if (at <= now && now - at < olderThanMs) break;
      this.lastCommand.delete(deviceId);
    }
  }

  /** Rate-limit entries held right now. For tests and the soak. */
  get rateLimitEntries(): number {
    return this.lastCommand.size;
  }

  // Board

  private async prepareBoard(): Promise<void> {
    const store = this.store;
    if (!store) return;
    try {
      const count = await seedEvent({
        store,
        eventName: this.eventName,
        replays: this.replayFiles,
        rasterize: this.rasterize,
        redact: this.redact,
        now: this.clock.now(),
        log: this.log,
      });
      if (count > 0) this.log(`Stored ${count} bundled recordings for event "${this.eventName}".`);
    } catch (error) {
      this.log(`Could not seed the board: ${describeError(error)}`);
    }
    for (const replay of this.replayFiles) {
      const local = seedMatchId(this.eventName, replay.id);
      const id = store.hasMatch(local) ? local : seedMatchId(RECORDING_LIBRARY, replay.id);
      if (store.hasMatch(id)) this.recordingIds.set(replay.id, id);
    }
    this.state = {
      ...this.state,
      leaderboard: this.loadLeaderboard() ?? this.state.leaderboard,
      gallery: galleryItems(store.gallery(this.eventName, ARENA_RULES.galleryMax)),
    };
  }

  private loadLeaderboard(): LeaderboardRow[] | null {
    if (!this.store) return null;
    try {
      return leaderboardRows(this.store.standings(this.eventName, rankedModels().map((model) => model.id)));
    } catch (error) {
      this.log(`Could not read the leaderboard: ${describeError(error)}`);
      return null;
    }
  }

  // Events

  private setPhase(phase: Phase, matchId: string | null, endsAt: number | null): void {
    this.emit({ type: "phase", phase, matchId, endsAt, now: this.clock.now() });
  }

  private emitQueue(): void {
    this.emit({
      type: "queue",
      items: this.queue.map((entry) => ({ id: entry.request.ticket, prompt: entry.request.prompt, kind: entry.request.kind })),
    });
  }

  private broadcastSnapshot(): void {
    const event: ArenaEvent = { type: "snapshot", state: this.state, now: this.clock.now() };
    this.send(event);
  }

  private emit(event: ArenaEvent): void {
    this.state = applyEvent(this.state, event);
    this.send(event);
  }

  private send(event: ArenaEvent): void {
    if (this.subscribers.size === 0) return;
    const data = JSON.stringify(event);
    for (const subscriber of [...this.subscribers.values()]) {
      try {
        subscriber.listener(event, data);
      } catch (error) {
        this.log(`Dropped a ${subscriber.role} client whose listener threw: ${describeError(error)}`);
        subscriber.unsubscribe();
      }
    }
  }
}
