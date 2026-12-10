/**
 * Arena state from events. The server keeps its state by applying every
 * event it sends with `applyEvent`, and a client does the same with every
 * event it receives. So the `snapshot` a reconnecting client gets is
 * exactly what it would have built from the events it missed.
 *
 * Pure functions, no side effects, and nothing is mutated: React can
 * compare old and new state by reference.
 */

import { ARENA_RULES } from "@config/arena";
import { emptyTelemetry, type ArenaEvent, type ArenaState, type MatchState, type Side, type SideState } from "./protocol";

function emptySide(): SideState {
  return { status: "connecting", ops: [], reasoning: "", telemetry: emptyTelemetry(), judge: null };
}

export function initialArenaState(overrides: Partial<ArenaState> = {}): ArenaState {
  return {
    phase: "pick",
    endsAt: null,
    mode: "replay",
    match: null,
    leaderboard: [],
    gallery: [],
    queue: [],
    eventName: "",
    replayPrompts: [],
    ...overrides,
  };
}

function withMatch(state: ArenaState, update: (match: MatchState) => MatchState): ArenaState {
  return state.match ? { ...state, match: update(state.match) } : state;
}

function withSide(state: ArenaState, side: Side, update: (current: SideState) => SideState): ArenaState {
  return withMatch(state, (match) => ({ ...match, sides: { ...match.sides, [side]: update(match.sides[side]) } }));
}

function keepTail(text: string): string {
  return text.length > ARENA_RULES.reasoningKeepChars ? text.slice(-ARENA_RULES.reasoningKeepChars) : text;
}

export function applyEvent(state: ArenaState, event: ArenaEvent): ArenaState {
  switch (event.type) {
    case "snapshot":
      return event.state;
    case "heartbeat":
      return state;
    case "phase":
      // Back in `pick`, the last match is done and off the stage.
      return { ...state, phase: event.phase, endsAt: event.endsAt, match: event.matchId === null ? null : state.match };
    case "match.start":
      return {
        ...state,
        match: {
          matchId: event.matchId,
          prompt: event.prompt,
          source: event.source,
          attract: event.attract,
          ticket: event.ticket,
          sides: { a: emptySide(), b: emptySide() },
          votes: { a: 0, b: 0, voters: 0 },
          reveal: null,
        },
      };
    case "draw.status":
      return withSide(state, event.side, (side) => ({ ...side, status: event.status }));
    case "draw.reasoning":
      return withSide(state, event.side, (side) => ({ ...side, reasoning: keepTail(side.reasoning + event.text) }));
    case "draw.op":
      return withSide(state, event.side, (side) => ({ ...side, ops: [...side.ops, event.op] }));
    case "draw.telemetry": {
      const { ttftMs, firstStrokeMs, elapsedMs, tokens, tokensPerSec } = event;
      return withSide(state, event.side, (side) => ({ ...side, telemetry: { ttftMs, firstStrokeMs, elapsedMs, tokens, tokensPerSec } }));
    }
    case "judge.result": {
      const { guess, confidence, similarity, match } = event;
      return withSide(state, event.side, (side) => ({ ...side, judge: { guess, confidence, similarity, match } }));
    }
    case "vote.tally":
      return withMatch(state, (match) => ({ ...match, votes: { a: event.a, b: event.b, voters: event.voters } }));
    case "reveal":
      return withMatch(state, (match) => ({
        ...match,
        reveal: { a: event.a, b: event.b, winner: event.winner, decidedBy: event.decidedBy, shareId: event.shareId },
      }));
    case "leaderboard":
      return { ...state, leaderboard: event.rows };
    case "gallery.add":
      return {
        ...state,
        // One item per stored match: a replay of a seeded recording moves its drawing to the front.
        gallery: [event.item, ...state.gallery.filter((item) => item.matchId !== event.item.matchId)].slice(0, ARENA_RULES.galleryMax),
      };
    case "queue":
      return { ...state, queue: event.items };
    case "mode":
      return { ...state, mode: event.mode };
    default:
      // An event this code does not know: a browser tab older than the server, most likely. Without
      // this the function returned nothing, and the state after it was gone.
      return state;
  }
}

/** Applies events in order. */
export function applyEvents(state: ArenaState, events: Iterable<ArenaEvent>): ArenaState {
  let next = state;
  for (const event of events) next = applyEvent(next, event);
  return next;
}
