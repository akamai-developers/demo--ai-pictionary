import { connection } from "next/server";
import { arenaReady, getArena } from "@/server/arena";
import { MATCH_ID_PATTERN } from "@/server/arena/ids";
import { getStore } from "@/server/store";
import type { Side } from "@/shared/protocol";

/** A Map, not an object: `__proto__` and `constructor` are path segments too, and an object has both. */
const FILES = new Map<string, Side>([
  ["a.png", "a"],
  ["b.png", "b"],
]);

const DAY = "public, max-age=86400";
const FOREVER = "public, max-age=31536000, immutable";

/**
 * A played match's drawing never changes: its id is random and used once.
 * A seeded recording's id is made from the event name and the recording's
 * name, so the same URL can mean a new drawing after a recording is
 * replaced or a database is reset. That one gets a day.
 */
function cacheControl(id: string): string {
  return id.startsWith("m") ? FOREVER : DAY;
}

/** A stored match's drawings: /api/matches/<id>/a.png and b.png. */
export async function GET(_request: Request, ctx: RouteContext<"/api/matches/[id]/[file]">) {
  await connection();
  const { id, file } = await ctx.params;
  const side = FILES.get(file);
  if (!side || !MATCH_ID_PATTERN.test(id)) return new Response("Not found", { status: 404 });
  await arenaReady(getArena());
  let png: Buffer | null = null;
  try {
    png = getStore().getDrawing(id, side);
  } catch {
    // No database: nothing stored, nothing to send.
  }
  if (!png) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(png), {
    headers: {
      "Content-Type": "image/png",
      "Content-Length": String(png.length),
      "Cache-Control": cacheControl(id),
    },
  });
}
