import { connection, type NextRequest } from "next/server";
import { arenaReady, getArena } from "@/server/arena";
import { publicMatch } from "@/server/board";
import { getStore } from "@/server/store";

const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 50;

/** The current event's stored matches, newest first. `?limit=` up to 50. */
export async function GET(request: NextRequest) {
  await connection();
  const arena = getArena();
  await arenaReady(arena);
  const raw = Number.parseInt(request.nextUrl.searchParams.get("limit") ?? "", 10);
  const limit = Number.isFinite(raw) ? Math.min(MAX_LIMIT, Math.max(1, raw)) : DEFAULT_LIMIT;
  let matches: ReturnType<typeof publicMatch>[] = [];
  try {
    matches = getStore().recentMatches(arena.eventName, limit).map(publicMatch);
  } catch {
    // No database: nothing stored, nothing to list.
  }
  return Response.json({ event: arena.eventName, matches }, { headers: { "Cache-Control": "no-store" } });
}
