/**
 * Ids for matches, tickets, and seeded recordings.
 *
 * Match ids appear in share links and in every drawing's element ids. The
 * alphabet has no vowels and no "l", so a random id can never spell a word,
 * and never a model name such as "qwen" or "glm" that would break the blind.
 */

import { createHash, getRandomValues } from "node:crypto";

const ALPHABET = "23456789bcdfghjkmnpqrstvwxz";

function randomChars(count: number): string {
  const bytes = getRandomValues(new Uint8Array(count * 2));
  let out = "";
  for (let i = 0; out.length < count; i++) {
    // 27 symbols: reject bytes past the last multiple of 27 so every symbol is equally likely.
    const byte = i < bytes.length ? bytes[i] : getRandomValues(new Uint8Array(1))[0];
    if (byte < 243) out += ALPHABET[byte % ALPHABET.length];
  }
  return out;
}

/** "m" and 10 symbols: about 2 * 10^14 values. */
export function newMatchId(): string {
  return `m${randomChars(10)}`;
}

/** "t" and 8 symbols. Identifies one prompt request. */
export function newTicket(): string {
  return `t${randomChars(8)}`;
}

/**
 * The stored match id for a bundled recording seeded into an event. The
 * same recording gets the same id in the same event, so seeding twice
 * cannot store it twice, and a replay of it can point at its stored PNGs.
 */
export function seedMatchId(eventName: string, replayId: string): string {
  const hash = createHash("sha256").update(eventName).digest("hex").slice(0, 6);
  return `s${hash}-${replayId}`;
}

export const MATCH_ID_PATTERN = /^[a-z][a-z0-9-]{1,80}$/;
