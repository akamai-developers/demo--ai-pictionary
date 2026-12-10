import { arenaReady, getArena } from "@/server/arena";
import { handleCommandRequest } from "@/server/arena/commands";
import { getEnv } from "@/server/env";
import { clientOf } from "@/server/peer";

/** One command: pick, remix, vote, wake, or the operator's custom, skip, and setMode. */
export async function POST(request: Request) {
  const arena = getArena();
  await arenaReady(arena);
  const env = getEnv();
  return handleCommandRequest(arena, request, { adminToken: env.adminToken, client: clientOf(request.headers, env.trustLoopback) });
}
