/**
 * The one event protocol. The server, the booth screen, tests, and
 * recorded replay files all use these types. A client cannot tell a live
 * match from a replay.
 *
 * The blind: no event before `reveal` may carry a model id, name, provider,
 * or accent color. Sides are only ever "a" and "b" until then.
 *
 * This is the starting shape from the build plan. Refine it here; do not
 * define a second copy anywhere else.
 */

import type { ModelTier } from "@config/models";
import type { SvgTag } from "./svg-schema";

export type Side = "a" | "b";
export const SIDES: readonly Side[] = ["a", "b"];

/** The judge's guess when it could not be reached or said nothing usable. Screens show no MATCH or MISS for it. */
export const NO_GUESS = "No guess";

export type Phase = "pick" | "countdown" | "draw" | "judge" | "vote" | "reveal" | "gallery";
export const PHASES: readonly Phase[] = ["pick", "countdown", "draw", "judge", "vote", "reveal", "gallery"];

export type DrawStatus = "connecting" | "thinking" | "drawing" | "done" | "dnf";
export type ArenaMode = "live" | "replay";
export type PromptKind = "card" | "remix" | "custom" | "attract";

/**
 * Who is on the other end of an event stream: a booth screen, or
 * `watch:arena`. Attract mode runs while at least one is connected.
 */
export type ClientRole = "booth" | "watch";
export const CLIENT_ROLES: readonly ClientRole[] = ["booth", "watch"];

/**
 * One step of a drawing, produced by the server-side SVG engine from
 * sanitized model output (src/server/svg).
 *
 * `node` numbers the elements of one drawing in document order, root = 0.
 * It is a key for the renderer, not the SVG `id` attribute. Every op for a
 * node comes after its parent's `open`, and its `close` comes after all of
 * its children, so ops can be applied one by one as they stream in.
 *
 * `attrs` use SVG names (`stroke-width`, `viewBox`, `href`); see
 * src/shared/svg-schema.ts for the React names. Any `id` attribute and
 * `#id` reference is already rewritten to an opaque id unique to the match
 * and side, so two drawings can share one DOM.
 */
export type SvgOp =
  | { kind: "open"; node: number; parent: number | null; tag: SvgTag; attrs: Record<string, string> }
  | { kind: "text"; node: number; text: string }
  | { kind: "close"; node: number };

export interface Telemetry {
  /** First token of any kind, reasoning included. */
  ttftMs: number | null;
  /** First rendered shape. */
  firstStrokeMs: number | null;
  elapsedMs: number;
  tokens: number;
  tokensPerSec: number;
}

export interface RevealCard {
  modelId: string;
  name: string;
  provider: string;
  tier: ModelTier;
  parameterSize?: string;
  accentColor: string;
  telemetry: Telemetry;
  dnf: boolean;
}

/** The end of a match: both real names, the winner, and what decided it. */
export interface RevealResult {
  a: RevealCard;
  b: RevealCard;
  winner: Side;
  decidedBy: "crowd" | "judge";
  /**
   * The id this match is stored under: GET /api/matches/<shareId>. A live
   * match is stored at the reveal, so this is its own id. A replay points at
   * the seeded copy of its recording, or at its own result when someone
   * voted. Null when nothing is stored (no database, or neither side
   * finished).
   */
  shareId: string | null;
}

export interface JudgeResult {
  guess: string;
  confidence: number;
  similarity: number;
  match: boolean;
}

export interface LeaderboardRow {
  rank: number;
  modelId: string;
  name: string;
  provider: string;
  accentColor: string;
  rating: number;
  wins: number;
  losses: number;
  matches: number;
  /** Mean time to first token over this event's matches. Null before the first match. */
  avgTtftMs: number | null;
  /** Mean tokens per second over this event's matches. Null before the first match. */
  avgTokensPerSec: number | null;
}

export interface GalleryItem {
  matchId: string;
  prompt: string;
  winner: Side;
  winnerModelId: string;
  winnerName: string;
  /** Drawing PNG. Gallery and share views never render model SVG inline. */
  imageUrl: string;
  createdAt: number;
}

/**
 * A prompt waiting its turn. `id` is the ticket the command response gave
 * the device that asked, so that client can find its own place in line.
 * The queue never says which device asked.
 */
export interface QueueItem {
  id: string;
  prompt: string;
  kind: PromptKind;
}

/**
 * Where a stored match came from. `live` is a real match at the booth.
 * `seed` is a bundled recording written on first launch so the board is
 * not empty. Replay matches are never stored.
 */
export type StoredMatchSource = "live" | "seed";

export interface MatchSideRecord {
  modelId: string;
  /** Clean SVG from the engine. Empty when the side did not finish. */
  svg: string;
  dnf: boolean;
  judge: JudgeResult | null;
  telemetry: Telemetry;
}

/** One finished match as stored, and as served by GET /api/matches/[id]. */
export interface MatchRecord {
  id: string;
  /** Milliseconds since the epoch. */
  createdAt: number;
  eventName: string;
  source: StoredMatchSource;
  prompt: string;
  promptKind: PromptKind;
  attract: boolean;
  a: MatchSideRecord;
  b: MatchSideRecord;
  votes: { a: number; b: number; voters: number };
  /** The side the judge scored higher. */
  judgeWinner: Side;
  /** The final winner: the crowd's majority, or the judge's pick on a tie or no votes. */
  winner: Side;
  decidedBy: "crowd" | "judge";
}

/** What one side of the current match looks like to a client. No model identity before reveal. */
export interface SideState {
  status: DrawStatus;
  ops: SvgOp[];
  reasoning: string;
  telemetry: Telemetry;
  judge: JudgeResult | null;
}

export interface MatchState {
  matchId: string;
  prompt: string;
  source: ArenaMode;
  attract: boolean;
  /** Ticket of the request that started the match, so the client that asked knows. Null for attract matches. */
  ticket: string | null;
  sides: Record<Side, SideState>;
  votes: { a: number; b: number; voters: number };
  reveal: RevealResult | null;
}

export interface ArenaState {
  phase: Phase;
  /** Server clock time the phase ends, or null when it has no fixed end. Compare with the event's `now`. */
  endsAt: number | null;
  mode: ArenaMode;
  /** The current match. Null in `pick`. */
  match: MatchState | null;
  leaderboard: LeaderboardRow[];
  /** Winning drawings, newest first. */
  gallery: GalleryItem[];
  queue: QueueItem[];
  /** EVENT_NAME. The leaderboard and gallery cover this event only. */
  eventName: string;
  /** Prompts with a recorded match. In replay mode, picking one of these plays its recording. */
  replayPrompts: string[];
}

/**
 * Everything the server sends. A client builds its state by applying
 * events in order with `applyEvent` (src/shared/arena-state.ts). The server
 * keeps its own state the same way, so a `snapshot` always equals the
 * events that came before it.
 *
 * `now` is the server's clock when the event was sent. Clients compare it
 * with `endsAt` to run countdowns without trusting their own clock.
 */
export type ArenaEvent =
  | { type: "snapshot"; state: ArenaState; now: number }
  | { type: "phase"; phase: Phase; matchId: string | null; endsAt: number | null; now: number }
  | { type: "match.start"; matchId: string; prompt: string; source: ArenaMode; attract: boolean; ticket: string | null }
  | { type: "draw.status"; side: Side; status: DrawStatus }
  | { type: "draw.reasoning"; side: Side; text: string }
  | { type: "draw.op"; side: Side; op: SvgOp }
  | ({ type: "draw.telemetry"; side: Side } & Telemetry)
  | ({ type: "judge.result"; side: Side } & JudgeResult)
  | { type: "vote.tally"; a: number; b: number; voters: number }
  | ({ type: "reveal" } & RevealResult)
  | { type: "leaderboard"; rows: LeaderboardRow[] }
  | { type: "gallery.add"; item: GalleryItem }
  | { type: "queue"; items: QueueItem[] }
  | { type: "mode"; mode: ArenaMode }
  /** Sent every ARENA_TIMINGS.heartbeatMs. A client that hears nothing for two of these should reconnect. */
  | { type: "heartbeat"; now: number };

export type ArenaEventType = ArenaEvent["type"];

/**
 * Commands a client sends to POST /api/arena/command. `deviceId` is a
 * random string the client keeps in localStorage. `custom`, `skip`, and
 * `setMode` are operator commands: they need ADMIN_TOKEN when it is set,
 * and without one they work only from the booth machine itself.
 */
export type ArenaCommand =
  /** Play one of the prompt cards in config/prompts.ts. */
  | { type: "pick"; deviceId: string; cardId: string }
  /** Play a Subject plus Twist prompt. */
  | { type: "remix"; deviceId: string; subjectId: string; twistId: string }
  | { type: "vote"; deviceId: string; matchId: string; side: Side }
  /** Someone touched the booth screen. Stops an attract match and opens the picker. */
  | { type: "wake"; deviceId: string }
  | { type: "custom"; deviceId: string; prompt: string }
  | { type: "skip"; deviceId: string }
  | { type: "setMode"; deviceId: string; mode: ArenaMode };

export type ArenaCommandType = ArenaCommand["type"];
export const OPERATOR_COMMANDS: readonly ArenaCommandType[] = ["custom", "skip", "setMode"];

export type CommandError =
  | "invalid"
  /** An operator command without the admin token, on a server that has one. */
  | "unauthorized"
  /** An operator command on a server with no admin token, from anywhere but the booth machine. */
  | "forbidden"
  | "rate-limited"
  | "unknown-prompt"
  | "queue-full"
  | "not-voting"
  | "nothing-to-skip"
  | "no-key"
  | "unavailable";

export type CommandResult =
  /** The prompt is drawing now. */
  | { ok: true; result: "started"; ticket: string; matchId: string }
  /** The prompt is in line. `position` 1 is next. */
  | { ok: true; result: "queued"; ticket: string; position: number }
  | { ok: true; result: "voted" | "awake" | "interrupted" | "skipped" | "mode-set" }
  | { ok: false; error: CommandError; message: string };

/** One side of a stored match as GET /api/matches serves it. Drawings are PNG URLs, never inline SVG. */
export interface PublicMatchSide {
  modelId: string;
  name: string;
  provider: string;
  tier: ModelTier;
  parameterSize?: string;
  accentColor: string;
  dnf: boolean;
  judge: JudgeResult | null;
  telemetry: Telemetry;
  /** Null when the side did not finish. */
  imageUrl: string | null;
}

/** A stored match as GET /api/matches and GET /api/matches/[id] serve it. */
export interface PublicMatch {
  id: string;
  createdAt: number;
  source: StoredMatchSource;
  prompt: string;
  promptKind: PromptKind;
  attract: boolean;
  a: PublicMatchSide;
  b: PublicMatchSide;
  votes: { a: number; b: number; voters: number };
  judgeWinner: Side;
  winner: Side;
  decidedBy: "crowd" | "judge";
}

export function emptyTelemetry(): Telemetry {
  return { ttftMs: null, firstStrokeMs: null, elapsedMs: 0, tokens: 0, tokensPerSec: 0 };
}
