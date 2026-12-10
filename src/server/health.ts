import { BRAND } from "@config/brand";
import { APP_VERSION } from "@/shared/version";
import type { ArenaMode, Phase } from "@/shared/protocol";

export interface HealthPayload {
  status: "ok";
  name: string;
  version: string;
  /** The arena's mode now. A live failure switches it to replay until the API answers again. */
  mode: ArenaMode;
  /**
   * The rest is for whoever runs the booth: a request from the booth
   * machine itself, or one with the admin token. It tells anyone else how
   * full the event stream is and how the server's memory is doing, which is
   * exactly the feedback an attempt to exhaust either would want.
   */
  phase?: Phase | null;
  /** Connected booth screens and watchers. */
  clients?: { screens: number };
  uptimeSec?: number;
  /** The server process's memory, in MB, so a long booth day can be watched for growth. */
  memory?: { rssMb: number; heapMb: number };
}

export interface HealthSource {
  mode: ArenaMode;
  phase?: Phase;
  clients?: { screens: number };
}

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

/** Body of GET /api/health. `detail` adds what only the operator should see. */
export function healthPayload(
  source: HealthSource,
  detail = true,
  uptimeSec = process.uptime(),
  memory = process.memoryUsage(),
): HealthPayload {
  const basic: HealthPayload = { status: "ok", name: BRAND.name, version: APP_VERSION, mode: source.mode };
  if (!detail) return basic;
  return {
    ...basic,
    phase: source.phase ?? null,
    clients: source.clients ?? { screens: 0 },
    uptimeSec: Math.round(uptimeSec),
    memory: { rssMb: mb(memory.rss), heapMb: mb(memory.heapUsed) },
  };
}
