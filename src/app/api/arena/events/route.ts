import { connection, type NextRequest } from "next/server";
import { arenaReady, getArena } from "@/server/arena";
import { parseRole, SSE_HEADERS, sseResponse } from "@/server/arena/sse";
import { getEnv } from "@/server/env";
import { clientOf } from "@/server/peer";

/**
 * The arena's event stream (Server-Sent Events). A snapshot first, then
 * every event. `?role=booth|watch` says who is watching.
 */
export async function GET(request: NextRequest) {
  await connection();
  const arena = getArena();
  await arenaReady(arena);
  return sseResponse(arena, {
    role: parseRole(request.nextUrl.searchParams.get("role")),
    signal: request.signal,
    client: clientOf(request.headers, getEnv().trustLoopback),
  });
}

/**
 * Headers only. Without this, Next.js would answer HEAD by running GET and
 * dropping its body: a stream opened for nobody.
 */
export function HEAD() {
  return new Response(null, { headers: SSE_HEADERS });
}
