import { expect, test, type Page } from "@playwright/test";

/**
 * The arena through the real server: the event stream in a browser, the
 * command endpoint, and the match API. The server runs in replay mode with
 * a fresh data folder, so the board starts with the seeded recordings.
 */

interface Received {
  type: string;
  [key: string]: unknown;
}

/** Opens an EventSource in the page and collects every event into window.__events. */
async function listen(page: Page, role = "booth") {
  await page.goto("/api/health");
  await page.evaluate((r) => {
    const events: unknown[] = [];
    (window as unknown as { __events: unknown[] }).__events = events;
    const source = new EventSource(`/api/arena/events?role=${r}`);
    source.onmessage = (message) => events.push(JSON.parse(message.data));
  }, role);
}

async function received(page: Page): Promise<Received[]> {
  return page.evaluate(() => (window as unknown as { __events: Received[] }).__events);
}

test("the event stream starts with a snapshot, and a pick plays a recorded match", async ({ page, request }) => {
  await listen(page);
  await expect.poll(async () => (await received(page))[0]?.type).toBe("snapshot");
  const [snapshot] = await received(page);
  const state = snapshot.state as { mode: string; eventName: string; leaderboard: unknown[]; gallery: unknown[] };
  expect(state).toMatchObject({ mode: "replay", eventName: "e2e" });
  expect(state.leaderboard).toHaveLength(10);
  expect(state.gallery.length).toBeGreaterThan(0);

  const res = await request.post("/api/arena/command", { data: { type: "pick", deviceId: "e2e-booth-0001", cardId: "fox-headphones" } });
  expect(res.status()).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, result: "started" });

  await expect.poll(async () => (await received(page)).filter((e) => e.type === "draw.op").length, { timeout: 20_000 }).toBeGreaterThan(10);
  const events = await received(page);
  const start = events.find((e) => e.type === "match.start")!;
  expect(start).toMatchObject({ prompt: "A fox wearing headphones", source: "replay", attract: false });
  // Health sees the booth that is listening.
  const health = await (await request.get("/api/health")).json();
  expect(health.clients.screens).toBeGreaterThanOrEqual(1);
});

test("the command endpoint validates what it is sent", async ({ request }) => {
  const bad = await request.post("/api/arena/command", { data: { type: "explode", deviceId: "e2e-device-0002" } });
  expect(bad.status()).toBe(400);
  const plain = await request.post("/api/arena/command", {
    headers: { "content-type": "text/plain" },
    data: JSON.stringify({ type: "wake", deviceId: "e2e-device-0002" }),
  });
  expect(plain.status()).toBe(415);
  const wake = await request.post("/api/arena/command", { data: { type: "wake", deviceId: "e2e-device-0002" } });
  expect(wake.status()).toBe(200);
});

test("the leaderboard, match list, match, and drawing PNGs are served", async ({ request }) => {
  const board = await (await request.get("/api/leaderboard")).json();
  expect(board.event).toBe("e2e");
  expect(board.rows).toHaveLength(10);
  expect(board.rows[0].rank).toBe(1);

  const list = await (await request.get("/api/matches?limit=3")).json();
  expect(list.matches).toHaveLength(3);
  const first = list.matches[0];
  expect(first.source).toBe("seed");
  expect(JSON.stringify(list)).not.toContain("<svg");

  const one = await request.get(`/api/matches/${first.id}`);
  expect(one.status()).toBe(200);
  expect((await one.json()).prompt).toBe(first.prompt);

  const png = await request.get(first.a.imageUrl);
  expect(png.status()).toBe(200);
  expect(png.headers()["content-type"]).toBe("image/png");
  const body = await png.body();
  expect(body.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");

  expect((await request.get("/api/matches/does-not-exist")).status()).toBe(404);
  expect((await request.get("/api/matches/mnothere000/a.png")).status()).toBe(404);
  // Only the two drawings are served. The share card and the match page are gone.
  expect((await request.get(`/api/matches/${first.id}/c.png`)).status()).toBe(404);
  expect((await request.get(`/api/matches/${first.id}/card.png`)).status()).toBe(404);
  expect((await request.get(`/m/${first.id}`)).status()).toBe(404);
});
