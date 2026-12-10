import { arenaReady, getArena } from "@/server/arena";
import { devScenesEnabled, getDevClock, runScene, sceneSchema } from "@/server/arena/dev";
import { isJsonRequest, readBodyText } from "@/server/http";
import { isLocalRequest, readPeer } from "@/server/peer";

/** A scene request is a few fields. */
const MAX_SCENE_BYTES = 4096;

/**
 * Dev scenes: freeze the arena in any phase of a recorded match. Answers
 * 404 unless the server runs `next dev` with DEV_SCENES=1, and only to a
 * request made on this machine: a scene moves the clock and switches the
 * mode with no admin token, so nobody else on the network may send one.
 * The body must be `application/json`, which a page on another site cannot
 * send. See src/server/arena/dev.ts for the request shapes.
 */
export async function POST(request: Request) {
  if (!devScenesEnabled()) return new Response("Not found", { status: 404 });
  if (!isLocalRequest(readPeer(request.headers), request.headers)) return new Response("Not found", { status: 404 });
  if (!isJsonRequest(request)) return Response.json({ ok: false, error: "Send application/json." }, { status: 415 });
  const read = await readBodyText(request, MAX_SCENE_BYTES);
  if (!read.ok) {
    return read.reason === "too-large"
      ? Response.json({ ok: false, error: "The scene is too large." }, { status: 413 })
      : Response.json({ ok: false, error: "Could not read the scene." }, { status: 400 });
  }
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return Response.json({ ok: false, error: "Send JSON." }, { status: 400 });
  }
  const parsed = sceneSchema.safeParse(body);
  if (!parsed.success) return Response.json({ ok: false, error: "Unknown scene." }, { status: 400 });
  const arena = getArena();
  await arenaReady(arena);
  const result = await runScene(arena, getDevClock(), parsed.data);
  return Response.json(result, { status: result.ok ? 200 : 400, headers: { "Cache-Control": "no-store" } });
}
