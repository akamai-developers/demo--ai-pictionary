import { connection } from "next/server";
import { arenaReady, getArena } from "@/server/arena";
import { MATCH_ID_PATTERN } from "@/server/arena/ids";
import { publicMatch } from "@/server/board";
import { getStore } from "@/server/store";

/**
 * One stored match, or a replay play shown as its recording with its own
 * result. A match that is still running is not stored yet, so it is a 404
 * until the reveal.
 */
export async function GET(_request: Request, ctx: RouteContext<"/api/matches/[id]">) {
  await connection();
  const { id } = await ctx.params;
  if (!MATCH_ID_PATTERN.test(id)) return Response.json({ error: "not-found" }, { status: 404 });
  await arenaReady(getArena());
  let record = null;
  try {
    record = getStore().getShareable(id)?.record ?? null;
  } catch {
    // No database.
  }
  if (!record) return Response.json({ error: "not-found" }, { status: 404 });
  return Response.json(publicMatch(record), { headers: { "Cache-Control": "no-store" } });
}
