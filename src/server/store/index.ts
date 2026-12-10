import path from "node:path";
import { getEnv } from "@/server/env";
import { ArenaStore } from "./store";

export { ArenaStore, type GalleryRow, type ModelStanding, type ReplayPlay, type Shareable } from "./store";

/** The database file for a DATA_DIR. */
export function databasePath(dataDir: string): string {
  return path.resolve(dataDir, "arena.db");
}

const STORE_KEY = Symbol.for("ai-pictionary.store");
const FAILED_KEY = Symbol.for("ai-pictionary.store-failed");

/** After the database could not be opened, how long before it is tried again. A failed try costs a quarter of a millisecond. */
const RETRY_OPEN_MS = 5_000;

/**
 * The process-wide store at $DATA_DIR/arena.db, opened on first use. It
 * lives on globalThis so dev reloads and separate route bundles share one
 * connection. In a server component or GET route, call `await connection()`
 * before using it, or Next.js runs the read at build time.
 *
 * Throws when the database cannot be opened, and for the next few seconds
 * without touching the file again. The booth runs without a store by
 * design, and every request to a match route calls this: opening and
 * failing each time cost a file handle and memory per request.
 */
export function getStore(): ArenaStore {
  const holder = globalThis as { [STORE_KEY]?: ArenaStore; [FAILED_KEY]?: { error: unknown; at: number } };
  if (holder[STORE_KEY]) return holder[STORE_KEY];
  const failed = holder[FAILED_KEY];
  const now = Date.now();
  if (failed && now >= failed.at && now - failed.at < RETRY_OPEN_MS) throw failed.error;
  try {
    holder[STORE_KEY] = ArenaStore.open(databasePath(getEnv().dataDir));
    holder[FAILED_KEY] = undefined;
    return holder[STORE_KEY];
  } catch (error) {
    holder[FAILED_KEY] = { error, at: now };
    throw error;
  }
}
