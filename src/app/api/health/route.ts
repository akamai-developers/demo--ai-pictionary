import { connection } from "next/server";
import { getArena } from "@/server/arena";
import { checkToken } from "@/server/arena/commands";
import { getEnv } from "@/server/env";
import { healthPayload, type HealthSource } from "@/server/health";
import { clientOf } from "@/server/peer";

/**
 * Status and mode for anyone. Phase, client counts, uptime, and memory for
 * the booth machine itself or a request with the admin token.
 */
export async function GET(request: Request) {
  // With Cache Components on, a GET handler that reads no request data is
  // prerendered at build time. connection() keeps this one per request.
  await connection();
  const env = getEnv();
  const client = clientOf(request.headers, env.trustLoopback);
  const detail = client.local || (env.adminToken !== undefined && checkToken(request.headers, env.adminToken, client) === "ok");
  let source: HealthSource;
  try {
    const arena = getArena();
    source = { mode: arena.mode, phase: arena.phase, clients: arena.clients };
  } catch {
    // Health must answer even if the arena could not start.
    source = { mode: env.mode };
  }
  return Response.json(healthPayload(source, detail), {
    headers: { "Cache-Control": "no-store" },
  });
}
