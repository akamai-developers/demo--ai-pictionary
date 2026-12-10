/**
 * Commands from a browser to POST /api/arena/command, and the device id
 * that goes with them. Never throws: a network failure is a result like
 * any other, so a tap can never put an error on the booth screen.
 */

import type { ArenaCommand, CommandResult } from "@/shared/protocol";

/** A command without its device id. The sender adds it. */
export type CommandInput = ArenaCommand extends infer C ? (C extends ArenaCommand ? Omit<C, "deviceId"> : never) : never;

const DEVICE_KEY = "ai-pictionary:device";
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

function randomId(length = 20): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => ALPHABET[byte % ALPHABET.length]).join("");
}

let memoryId: string | null = null;

/**
 * A random id kept in localStorage, so one person gets one vote and one
 * place in line. Falls back to an in-memory id when storage is blocked.
 */
export function deviceId(): string {
  try {
    const stored = localStorage.getItem(DEVICE_KEY);
    if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) return stored;
    const fresh = randomId();
    localStorage.setItem(DEVICE_KEY, fresh);
    return fresh;
  } catch {
    memoryId ??= randomId();
    return memoryId;
  }
}

const TOKEN_KEY = "ai-pictionary:admin-token";

/**
 * True when what this page sends cannot be read on the way: https, or the
 * booth machine talking to itself on localhost. On plain http across a
 * network anyone on it can read a request, the operator token included.
 */
export function tokenIsPrivate(): boolean {
  return typeof window !== "undefined" && window.isSecureContext;
}

/**
 * The operator token saved in this browser, or "". On a page that is not
 * private there is none: one saved there by an older version of the panel
 * is removed, so it does not go out with every tap from now on.
 */
export function storedToken(): string {
  try {
    if (!tokenIsPrivate()) {
      if (typeof localStorage !== "undefined" && localStorage.getItem(TOKEN_KEY) !== null) localStorage.removeItem(TOKEN_KEY);
      return "";
    }
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

/**
 * Saves the operator token in this browser, or removes it when empty.
 * Only on a private connection: a token saved on a plain http page would
 * cross the network with every command from then on. Returns whether it
 * was saved.
 */
export function storeToken(token: string): boolean {
  try {
    if (!token) {
      localStorage.removeItem(TOKEN_KEY);
      return false;
    }
    if (!tokenIsPrivate()) return false;
    localStorage.setItem(TOKEN_KEY, token);
    return true;
  } catch {
    // Storage blocked: the token lasts until the panel closes.
    return false;
  }
}

/** A command that got no answer in this long is reported as unavailable, so a tap never waits forever. */
const COMMAND_TIMEOUT_MS = 8_000;

/**
 * Sends one command. A saved operator token goes with every command from
 * this browser: it is how a booth screen proves it is the booth when the
 * server cannot tell from the connection (Docker, a second machine).
 */
export async function sendCommand(command: CommandInput, options: { token?: string; fetch?: typeof fetch } = {}): Promise<CommandResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const saved = options.token === undefined ? storedToken() : "";
  const token = options.token ?? saved;
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const res = await (options.fetch ?? fetch)("/api/arena/command", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...command, deviceId: deviceId() }),
      cache: "no-store",
      signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
    });
    // The server says the saved token is not its token (a new event, a new token). Forget it: sent
    // with every tap, it would count as a wrong guess each time. A typed one is the panel's to deal with.
    if (saved && res.headers?.get("x-admin-token") === "wrong") storeToken("");
    const body = (await res.json()) as CommandResult;
    if (body && typeof body === "object" && "ok" in body) return body;
    return { ok: false, error: "unavailable", message: "Unexpected reply." };
  } catch {
    return { ok: false, error: "unavailable", message: "Could not reach the server." };
  }
}
