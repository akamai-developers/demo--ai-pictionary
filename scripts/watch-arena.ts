/**
 * npm run watch:arena
 *
 * Prints the arena's event stream in a terminal, to check the server
 * without a browser. It connects to /api/arena/events like a booth screen,
 * so attract mode runs while it watches.
 *
 *   npm run watch:arena                                  http://localhost:3000
 *   npm run watch:arena -- --url http://localhost:3210
 *   npm run watch:arena -- --pick pelican-bicycle         play a card once connected
 *   npm run watch:arena -- --remix t-rex:espresso         play a Subject plus Twist
 *   npm run watch:arena -- --custom "A cat on a skateboard" --token <ADMIN_TOKEN>
 *   npm run watch:arena -- --mode live                    operator: switch live or replay
 *   npm run watch:arena -- --vote a                       vote for side A in every vote
 *   npm run watch:arena -- --matches 2 --timeout 300      exit 0 after 2 matches, 1 on timeout
 *   npm run watch:arena -- --raw                          every event as one JSON line
 *
 * The token defaults to ADMIN_TOKEN from .env. Nothing here calls the
 * inference API; the server does.
 */

import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { applyEvent, initialArenaState } from "@/shared/arena-state";
import type { ArenaCommand, ArenaEvent, ArenaState, CommandResult, Side } from "@/shared/protocol";
import { loadDotEnv } from "./lib/cli";

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    pick: { type: "string" },
    remix: { type: "string" },
    custom: { type: "string" },
    mode: { type: "string" },
    vote: { type: "string" },
    matches: { type: "string" },
    timeout: { type: "string" },
    raw: { type: "boolean", default: false },
    token: { type: "string" },
  },
});

loadDotEnv();
const base = (values.url ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/+$/, "");
const token = values.token ?? process.env.ADMIN_TOKEN;
const deviceId = `watch-${randomBytes(6).toString("hex")}`;
const wantMatches = values.matches ? Math.max(1, Number(values.matches)) : null;
const voteFor: Side | null = values.vote === "a" || values.vote === "b" ? values.vote : null;
const started = Date.now();

const DIM = process.stdout.isTTY ? "\x1b[2m" : "";
const BOLD = process.stdout.isTTY ? "\x1b[1m" : "";
const RESET = process.stdout.isTTY ? "\x1b[0m" : "";

function stamp(): string {
  return `${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s`;
}

function line(kind: string, text: string): void {
  console.log(`${DIM}${stamp()}${RESET}  ${kind.padEnd(8)} ${text}`);
}

function seconds(ms: number | null): string {
  return ms === null ? "-" : `${(ms / 1000).toFixed(2)}s`;
}

async function send(command: ArenaCommand): Promise<CommandResult | null> {
  try {
    const response = await fetch(`${base}/api/arena/command`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(command),
    });
    const result = (await response.json()) as CommandResult;
    line("command", `${command.type} -> ${result.ok ? result.result : `${result.error}: ${result.message}`}`);
    return result;
  } catch (error) {
    line("command", `${command.type} failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** The commands from the flags, sent once after the first snapshot. */
async function sendStartCommands(): Promise<void> {
  if (values.mode === "live" || values.mode === "replay") await send({ type: "setMode", deviceId, mode: values.mode });
  if (values.pick) await send({ type: "pick", deviceId, cardId: values.pick });
  if (values.remix) {
    const [subjectId, twistId] = values.remix.split(":");
    await send({ type: "remix", deviceId, subjectId: subjectId ?? "", twistId: twistId ?? "" });
  }
  if (values.custom) {
    await new Promise((resolve) => setTimeout(resolve, values.pick || values.remix ? 1_100 : 0));
    await send({ type: "custom", deviceId, prompt: values.custom });
  }
}

function describeSnapshot(state: ArenaState): string {
  const top = state.leaderboard
    .slice(0, 3)
    .map((row) => `${row.rank}. ${row.name} ${Math.round(row.rating)}`)
    .join(", ");
  return `phase ${state.phase}, ${state.mode} mode, event "${state.eventName}", ${state.gallery.length} in gallery, ${state.queue.length} queued. Top: ${top}`;
}

let state = initialArenaState();
let reveals = 0;
let finished = 0;
let sentStart = false;

function print(event: ArenaEvent, before: ArenaState): void {
  const match = state.match;
  switch (event.type) {
    case "snapshot":
      line("snapshot", describeSnapshot(event.state));
      break;
    case "phase": {
      const left = event.endsAt === null ? "" : ` (${((event.endsAt - event.now) / 1000).toFixed(1)}s)`;
      line("phase", `${BOLD}${event.phase}${RESET}${left}`);
      break;
    }
    case "match.start":
      line("match", `${BOLD}"${event.prompt}"${RESET}  ${event.source}${event.attract ? ", attract" : ""}  ${event.matchId}${event.ticket ? ` ticket ${event.ticket}` : ""}`);
      break;
    case "draw.status": {
      const side = match?.sides[event.side];
      if ((event.status === "done" || event.status === "dnf") && side) {
        const shapes = side.ops.filter((op) => op.kind === "open").length;
        const t = side.telemetry;
        line(`side ${event.side}`, `${event.status}  ${shapes} elements, ${t.tokens} tokens in ${seconds(t.elapsedMs)}, first token ${seconds(t.ttftMs)}, ${t.tokensPerSec} tok/s`);
      } else {
        line(`side ${event.side}`, event.status);
      }
      break;
    }
    case "judge.result":
      line(`judge ${event.side}`, `"${event.guess}"  ${event.match ? "MATCH" : "MISS"} ${Math.round(event.similarity * 100)}%  (confidence ${event.confidence})`);
      break;
    case "vote.tally":
      line("votes", `A ${event.a}  B ${event.b}  (${event.voters} voters)`);
      break;
    case "reveal": {
      reveals += 1;
      const card = (side: Side) => {
        const c = event[side];
        return `${side.toUpperCase()} ${c.name}${c.dnf ? " (did not finish)" : ""}`;
      };
      line("reveal", `${card("a")}  vs  ${card("b")}  ->  ${BOLD}${event[event.winner].name}${RESET} wins (${event.decidedBy})`);
      break;
    }
    case "leaderboard": {
      const moved = event.rows
        .filter((row) => before.leaderboard.find((old) => old.modelId === row.modelId)?.rating !== row.rating)
        .map((row) => `${row.name} ${Math.round(row.rating)} (#${row.rank})`);
      line("board", moved.length ? moved.join(", ") : "no change");
      break;
    }
    case "gallery.add":
      line("gallery", `+ "${event.item.prompt}" by ${event.item.winnerName}  ${event.item.imageUrl}`);
      break;
    case "queue":
      line("queue", event.items.length ? event.items.map((item, i) => `${i + 1}. ${item.prompt}`).join("  ") : "empty");
      break;
    case "mode":
      line("mode", event.mode);
      break;
    case "draw.op":
    case "draw.telemetry":
    case "draw.reasoning":
    case "heartbeat":
      break;
  }
}

function handle(event: ArenaEvent): void {
  const before = state;
  state = applyEvent(state, event);
  if (values.raw) console.log(JSON.stringify(event));
  else print(event, before);

  if (event.type === "snapshot" && !sentStart) {
    sentStart = true;
    void sendStartCommands();
  }
  if (event.type === "phase" && event.phase === "vote" && voteFor && state.match) {
    void send({ type: "vote", deviceId, matchId: state.match.matchId, side: voteFor });
  }
  // A match is over when the phase after its gallery arrives.
  if (event.type === "phase" && before.phase === "gallery" && event.phase !== "gallery") {
    finished += 1;
    if (wantMatches !== null && finished >= wantMatches) {
      line("done", `${finished} match${finished === 1 ? "" : "es"} finished, ${reveals} revealed.`);
      process.exit(0);
    }
  }
}

async function readStream(signal: AbortSignal): Promise<void> {
  const response = await fetch(`${base}/api/arena/events?role=watch`, {
    headers: { accept: "text/event-stream" },
    signal,
  });
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = block
        .split("\n")
        .filter((row) => row.startsWith("data:"))
        .map((row) => row.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) handle(JSON.parse(data) as ArenaEvent);
    }
  }
}

async function main(): Promise<void> {
  if (values.timeout) {
    setTimeout(() => {
      line("timeout", `${values.timeout}s passed with ${finished} of ${wantMatches ?? "?"} matches finished.`);
      process.exit(1);
    }, Number(values.timeout) * 1000).unref();
  }
  console.log(`Watching ${base}/api/arena/events. Ctrl+C to stop.`);
  let wait = 1_000;
  for (;;) {
    const controller = new AbortController();
    try {
      await readStream(controller.signal);
      line("stream", "ended. Reconnecting.");
      wait = 1_000;
    } catch (error) {
      line("stream", `${error instanceof Error ? error.message : String(error)}. Retrying in ${wait / 1000}s.`);
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
    wait = Math.min(wait * 2, 10_000);
  }
}

process.on("SIGINT", () => process.exit(0));
main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
