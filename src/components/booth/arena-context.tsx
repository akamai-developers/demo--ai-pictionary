"use client";

import { createContext, useContext, useSyncExternalStore } from "react";
import type { ArenaClient, ClientSnapshot } from "@/client/arena-client";

/** What views read from the arena: the snapshot, the snapshot the server rendered, change notices, and the server's clock. */
export type ArenaSource = Pick<ArenaClient, "getSnapshot" | "getServerSnapshot" | "subscribe" | "serverNow">;

const ArenaContext = createContext<ArenaSource | null>(null);

export const ArenaProvider = ArenaContext.Provider;

export function useArenaClient(): ArenaSource {
  const client = useContext(ArenaContext);
  if (!client) throw new Error("useArenaClient needs an ArenaProvider.");
  return client;
}

/**
 * Subscribes to one slice of the arena. The component re-renders only when
 * the slice changes, so `select` must return a primitive or an object that
 * is already in the snapshot, never a new one.
 *
 * Hydration reads the snapshot the server rendered, not the current one, so
 * a part that hydrates late matches its server HTML. React then re-renders it
 * with the current snapshot.
 */
export function useArena<T>(select: (snapshot: ClientSnapshot) => T): T {
  const client = useArenaClient();
  return useSyncExternalStore(
    client.subscribe,
    () => select(client.getSnapshot()),
    () => select(client.getServerSnapshot()),
  );
}
