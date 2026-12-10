import { connection } from "next/server";
import { arenaReady, getArena } from "@/server/arena";

/** The current event's rankings, best first. */
export async function GET() {
  await connection();
  const arena = getArena();
  await arenaReady(arena);
  const state = arena.snapshot();
  return Response.json({ event: state.eventName, rows: state.leaderboard }, { headers: { "Cache-Control": "no-store" } });
}
