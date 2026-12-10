/**
 * POST /api/arena/command: validation and access rules in front of Arena.command.
 *
 * - The body must be JSON with `Content-Type: application/json`. A web page
 *   on another site cannot send that without a CORS preflight, which this
 *   app never answers, so it cannot drive the booth.
 * - Bodies over MAX_COMMAND_BYTES are refused, and never read past that.
 * - Operator commands (custom, skip, setMode). With ADMIN_TOKEN set they
 *   need `Authorization: Bearer <ADMIN_TOKEN>`, from anywhere. With none
 *   set they work only from this machine itself (src/server/peer.ts).
 * - An address that sends too many wrong tokens is locked out for the rest
 *   of the minute.
 * - The arena itself enforces one command per second per device and the
 *   per-address limits.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ARENA_RULES } from "@config/arena";
import { isJsonRequest, readBodyText } from "@/server/http";
import type { Client } from "@/server/peer";
import { OPERATOR_COMMANDS, type ArenaCommand, type CommandError, type CommandResult } from "@/shared/protocol";
import type { Arena } from "./arena";

export const MAX_COMMAND_BYTES = 4096;

const deviceId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const key = z.string().min(1).max(64);

export const commandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pick"), deviceId, cardId: key }),
  z.object({ type: z.literal("remix"), deviceId, subjectId: key, twistId: key }),
  z.object({ type: z.literal("vote"), deviceId, matchId: z.string().min(1).max(100), side: z.enum(["a", "b"]) }),
  z.object({ type: z.literal("wake"), deviceId }),
  // Cut to ARENA_RULES.customPromptMaxChars by the arena after cleaning.
  z.object({ type: z.literal("custom"), deviceId, prompt: z.string().max(1000) }),
  z.object({ type: z.literal("skip"), deviceId }),
  z.object({ type: z.literal("setMode"), deviceId, mode: z.enum(["live", "replay"]) }),
]) satisfies z.ZodType<ArenaCommand>;

export const ERROR_STATUS: Record<CommandError, number> = {
  invalid: 400,
  "unknown-prompt": 400,
  unauthorized: 401,
  forbidden: 403,
  "not-voting": 409,
  "queue-full": 409,
  "nothing-to-skip": 409,
  "no-key": 409,
  "rate-limited": 429,
  unavailable: 503,
};

/** What the command route knows about a request before it runs it. */
export interface CommandAccess {
  /** ADMIN_TOKEN, when one is set. */
  adminToken: string | undefined;
  /** Who sent the request (src/server/peer.ts). */
  client: Client;
}

export type TokenCheck = "ok" | "none" | "wrong" | "locked";

interface Attempts {
  windowStart: number;
  count: number;
}

const ATTEMPT_WINDOW_MS = 60_000;
const ATTEMPT_ENTRIES_MAX = 5_000;
/** On globalThis: every route that takes the token counts wrong ones in one place, whatever bundle it is in. */
const ATTEMPTS_KEY = Symbol.for("arena.token-attempts");

function attempts(): Map<string, Attempts> {
  const holder = globalThis as { [ATTEMPTS_KEY]?: Map<string, Attempts> };
  return (holder[ATTEMPTS_KEY] ??= new Map());
}

/** Forgets every wrong token counted so far. For tests. */
export function resetTokenAttempts(): void {
  attempts().clear();
}

function digest(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

/**
 * Compares the request's bearer token with ADMIN_TOKEN, in constant time.
 *
 * - "none": the request carries no bearer token.
 * - "wrong": it does not match. Counted against the client's address.
 * - "locked": that address sent `wrongTokensPerMinute` wrong ones this
 *   minute, so this one was not looked at. Without the lock a short token
 *   could be found by trying, at thousands of guesses a second.
 *
 * The booth's own browser (`client.local`) is never locked out: nobody else
 * can send from its address.
 */
export function checkToken(headers: Headers, adminToken: string, client: Client, now: number = Date.now()): TokenCheck {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(headers.get("authorization") ?? "");
  if (!match) return "none";
  const table = attempts();
  const entry = client.local ? undefined : table.get(client.address);
  const current = entry && now >= entry.windowStart && now - entry.windowStart < ATTEMPT_WINDOW_MS ? entry : undefined;
  if (current && current.count >= ARENA_RULES.wrongTokensPerMinute) return "locked";
  if (timingSafeEqual(digest(match[1]), digest(adminToken))) return "ok";
  if (client.local) return "wrong";

  if (current) current.count += 1;
  else table.set(client.address, { windowStart: now, count: 1 });
  if ((current?.count ?? 1) === ARENA_RULES.wrongTokensPerMinute) {
    console.warn(`[arena] ${ARENA_RULES.wrongTokensPerMinute} wrong operator tokens from ${client.address} in a minute. Locked out until the minute ends.`);
  }
  if (table.size > ATTEMPT_ENTRIES_MAX) {
    for (const [address, value] of table) if (now - value.windowStart >= ATTEMPT_WINDOW_MS) table.delete(address);
    // Still full of live entries: forget the oldest. A flood of addresses must not grow this without bound.
    for (const address of table.keys()) {
      if (table.size <= ATTEMPT_ENTRIES_MAX) break;
      table.delete(address);
    }
  }
  return "wrong";
}

/** Set to "wrong" on the answer to a command that carried a bearer token which did not match. */
export const TOKEN_HEADER = "x-admin-token";

function reply(result: CommandResult, status: number, wrongToken = false): Response {
  return Response.json(result, { status, headers: { "Cache-Control": "no-store", ...(wrongToken ? { [TOKEN_HEADER]: "wrong" } : {}) } });
}

function refuse(error: CommandError, message: string, status: number = ERROR_STATUS[error]): Response {
  return reply({ ok: false, error, message }, status);
}

export async function handleCommandRequest(arena: Arena, request: Request, access: CommandAccess): Promise<Response> {
  if (!isJsonRequest(request)) return refuse("invalid", "Send the command as application/json.", 415);
  const read = await readBodyText(request, MAX_COMMAND_BYTES);
  if (!read.ok) {
    return read.reason === "too-large" ? refuse("invalid", "The command is too large.", 413) : refuse("invalid", "Could not read the command.");
  }

  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return refuse("invalid", "The command is not valid JSON.");
  }
  const parsed = commandSchema.safeParse(body);
  if (!parsed.success) return refuse("invalid", "Unknown or malformed command.");
  const command = parsed.data;

  const { adminToken, client } = access;
  let hasToken = false;
  let locked = false;
  // A browser that sends a saved token with every tap is told when it is wrong, and forgets it.
  // Otherwise a stale one in a kiosk would count as a wrong guess on every tap and keep the
  // address locked out of operator commands. A server with no token says the same to any bearer.
  let wrongToken = !adminToken && /^Bearer\s+\S/i.test(request.headers.get("authorization") ?? "");
  if (adminToken) {
    const check = checkToken(request.headers, adminToken, client);
    locked = check === "locked";
    hasToken = check === "ok";
    wrongToken = check === "wrong";
  }
  const admin = adminToken ? hasToken : client.local;
  if (OPERATOR_COMMANDS.includes(command.type) && !admin) {
    // Only operator commands are refused while an address is locked. A tap, a pick, or a vote that
    // carries a token (a booth screen sends its saved one with everything) still runs, as from
    // anyone: or a stale token in a kiosk, or a neighbor's wrong guesses, would stop the booth.
    if (locked) return refuse("rate-limited", "Too many wrong tokens from this address. Wait a minute.");
    if (adminToken) return reply({ ok: false, error: "unauthorized", message: "Operator commands need the admin token." }, 401, wrongToken);
    return refuse("forbidden", "Operator commands work on the booth machine only. To use them from here, set ADMIN_TOKEN in .env.");
  }

  // The booth's own browser, or an operator.
  const trusted = client.local || hasToken;
  const result = arena.command(command, {
    admin,
    // With a token set, only the booth or an operator stops an attract match. Without one the
    // booth cannot prove who it is from another machine (Docker), so a wake from anyone counts.
    sender: { address: client.address, trusted, wake: trusted || !adminToken },
  });
  return reply(result, result.ok ? 200 : ERROR_STATUS[result.error], wrongToken);
}
