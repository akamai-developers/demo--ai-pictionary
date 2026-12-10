import { getEnv } from "@/server/env";
import { describeError, getInferenceClient } from "@/server/inference/client";
import { loadReplays } from "@/server/replay/format";
import { peerStampInstalled } from "@/server/peer";
import { getStore, type ArenaStore } from "@/server/store";
import { Arena } from "./arena";
import { devScenesEnabled, getDevClock } from "./dev";

export { Arena, cleanCustomPrompt, type ArenaClients, type ArenaListener, type ArenaOptions, type ModeReason } from "./arena";

const ARENA_KEY = Symbol.for("ai-pictionary.arena");

function log(message: string): void {
  console.log(`[arena] ${message}`);
}

/**
 * The process-wide arena, created and started on first use. It lives on
 * globalThis so dev reloads and every route bundle share one arena, one
 * match, and one set of timers. A database that cannot be opened does not
 * stop the booth: the arena runs and stores nothing.
 */
export function getArena(): Arena {
  const holder = globalThis as { [ARENA_KEY]?: Arena };
  if (!holder[ARENA_KEY]) {
    const env = getEnv();
    let store: ArenaStore | null = null;
    try {
      store = getStore();
    } catch (error) {
      log(`Could not open the database in DATA_DIR (${describeError(error)}). Matches will not be saved.`);
    }
    const { replays, rejected } = loadReplays();
    for (const { file, reason } of rejected) log(`Skipped replays/${file}: ${reason}`);
    const devScenes = devScenesEnabled();
    const arena = new Arena({
      eventName: env.eventName,
      visionModelId: env.visionModelId,
      mode: env.mode,
      autoPlay: process.env.BOOTH_AUTOPLAY === "1",
      modeReason: env.modeReason,
      client: getInferenceClient(),
      store,
      replays,
      log,
      // Dev scenes (DEV_SCENES=1, never in production) run the arena on a clock they can stop.
      ...(devScenes ? { clock: getDevClock() } : {}),
    });
    holder[ARENA_KEY] = arena;
    log(`Started in ${arena.mode} mode for event "${env.eventName}" with ${replays.length} recorded matches.`);
    if (devScenes) log("Dev scenes are on (DEV_SCENES=1): POST /api/dev/scene can freeze the arena.");
    if (!peerStampInstalled()) {
      // src/instrumentation.ts did not run: a build from before it existed, most likely.
      log("Client addresses are not known to this server. Every client counts as one address and none as the booth machine. Run `npm run build` again.");
    }
    void arena.start();
  }
  return holder[ARENA_KEY];
}

/** Waits for start-up, at most `ms`. A slow seed must not hold a client forever. */
export async function arenaReady(arena: Arena, ms = 10_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([arena.ready, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}
