import { expect, test, type Page } from "@playwright/test";
import { scene } from "./scenes";

/**
 * The security pass through the real server: headers on every surface, no
 * outside requests and no CSP violations on any page, input limits, and a
 * hostile operator prompt that must stay text. The unit tests cover the
 * same rules one layer down (security, arena-http, svg-hostile, svg-work).
 */

const FAKE_API = "http://127.0.0.1:3211";

/** Requests a page makes to other origins, and CSP violations it reports. */
function watchPage(page: Page, origin: string): { outside: string[]; violations: string[] } {
  const seen = { outside: [] as string[], violations: [] as string[] };
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (["http:", "https:", "ws:", "wss:"].includes(url.protocol) && url.origin !== origin) seen.outside.push(req.url());
  });
  page.on("console", (msg) => {
    if (/Content Security Policy|Refused to|CSP violation/i.test(msg.text())) seen.violations.push(msg.text());
  });
  void page.addInitScript(() =>
    document.addEventListener("securitypolicyviolation", (event) => console.error(`CSP violation: ${event.violatedDirective} ${event.blockedURI}`)),
  );
  return seen;
}

test.afterAll(async ({ request }) => {
  await request.post(`${FAKE_API}/__faults`, { data: {} });
  await request.post("/api/arena/command", { data: { type: "setMode", deviceId: "e2e-security-mode", mode: "replay" } });
  await scene(request, { action: "pick" });
  await scene(request, { action: "resume" });
});

test("every page and API answer carries the security headers", async ({ request }) => {
  const { matches } = await (await request.get("/api/matches?limit=1")).json();
  const id = matches[0].id;
  for (const path of ["/", "/api/health", `/api/matches/${id}`, `/api/matches/${id}/a.png`, "/no-such-page"]) {
    const headers = (await request.get(path)).headers();
    expect(headers["content-security-policy"], path).toContain("default-src 'self'");
    expect(headers["content-security-policy"], path).toContain("frame-ancestors 'none'");
    expect(headers["x-content-type-options"], path).toBe("nosniff");
    expect(headers["x-frame-options"], path).toBe("DENY");
  }
});

test("there is no page for other devices to join from: /play is a 404", async ({ request }) => {
  expect((await request.get("/play")).status()).toBe(404);
});

test("the booth loads nothing from outside and breaks no CSP rule", async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const booth = watchPage(page, origin);
  await scene(request, { action: "freeze", replayId: "lighthouse-storm", phase: "reveal", atMs: 1_500 });
  await page.goto("/", { waitUntil: "load" });
  await page.locator('[data-testid="booth"][data-connection="open"]').waitFor();
  await page.waitForTimeout(1_500);
  // The film strip's drawings are PNGs from this server. They must load under the image rule.
  // (The flying copy of a winner has no src until a drawing flies, so it does not count.)
  const images = await page.evaluate(() =>
    Array.from(document.images)
      .filter((img) => img.getAttribute("src"))
      .map((img) => ({ src: img.src, loaded: img.complete && img.naturalWidth > 0 })),
  );
  expect(images.length).toBeGreaterThan(0);
  expect(images.filter((img) => !img.loaded)).toEqual([]);

  expect(booth.outside, "booth").toEqual([]);
  expect(booth.violations, "booth").toEqual([]);
});

test("the command endpoint enforces its limits through the real server", async ({ request }) => {
  const big = await request.post("/api/arena/command", {
    headers: { "content-type": "application/json" },
    data: JSON.stringify({ type: "wake", deviceId: "e2e-security-0001", pad: "x".repeat(5_000) }),
  });
  expect(big.status()).toBe(413);
  const badDevice = await request.post("/api/arena/command", { data: { type: "wake", deviceId: "<script>" } });
  expect(badDevice.status()).toBe(400);
  const form = await request.post("/api/arena/command", { form: { type: "wake", deviceId: "e2e-security-0002" } });
  expect(form.status()).toBe(415);
  const huge = await request.get("/api/matches?limit=100000");
  expect(huge.status()).toBe(200);
  expect((await huge.json()).matches.length).toBeLessThanOrEqual(50);
});

test("a hostile operator prompt is cleaned, cut to 120 characters, and shown as text", async ({ page, request }) => {
  await request.post(`${FAKE_API}/__faults`, { data: { paceMs: 8 } });
  await scene(request, { action: "pick" });
  await scene(request, { action: "resume" });
  expect((await request.post("/api/arena/command", { data: { type: "setMode", deviceId: "e2e-security-mode", mode: "live" } })).status()).toBe(200);
  await page.goto("/", { waitUntil: "load" });
  await page.locator('[data-testid="booth"][data-connection="open"]').waitFor();

  const hostile = `<img src=x onerror=alert(1)> ‮evil\u0000 ${"a dragon eating tacos ".repeat(20)}`;
  const res = await request.post("/api/arena/command", { data: { type: "custom", deviceId: "e2e-security-0003", prompt: hostile } });
  expect(res.status()).toBe(200);
  const headline = page.getByTestId("prompt-text");
  await expect(headline).toContainText("<img src=x onerror=alert(1)>");
  const text = (await headline.textContent())!.replace(/^“|”$/g, "");
  expect([...text].length).toBeLessThanOrEqual(120);
  expect(text).not.toMatch(/[\u0000‮]/);
  // Text, not markup: no image element came with it.
  expect(await page.locator('[data-testid="prompt"] img').count()).toBe(0);
});

/** What a request that came through a proxy carries. The server then knows it is not the booth machine's own. */
const VIA_PROXY = { "x-forwarded-for": "203.0.113.7" };

test("operator commands with no admin token work on this machine only", async ({ request }) => {
  const mode = { type: "setMode", deviceId: "e2e-security-op01", mode: "replay" };
  // The tests run on the server's own machine, with no token: allowed.
  expect((await request.post("/api/arena/command", { data: mode })).status()).toBe(200);
  // The same request as it would arrive from anywhere else.
  const elsewhere: Record<string, string>[] = [
    VIA_PROXY,
    { via: "1.1 tunnel" },
    { forwarded: "for=203.0.113.7" },
    // A page that reached 127.0.0.1 through DNS rebinding sends its own host name.
    { host: "evil.example:3210" },
    // A stamp made up by the client is thrown away. With a proxy header it is still not local.
    { ...VIA_PROXY, "x-arena-peer": "0123456789abcdef0123456789abcdef direct 127.0.0.1" },
  ];
  for (const headers of elsewhere) {
    const refused = await request.post("/api/arena/command", { data: mode, headers });
    expect(refused.status(), JSON.stringify(headers)).toBe(403);
    expect(await refused.json()).toMatchObject({ ok: false, error: "forbidden" });
  }
  for (const type of ["skip", "custom"]) {
    const refused = await request.post("/api/arena/command", { data: { type, deviceId: "e2e-security-op02", prompt: "anything" }, headers: VIA_PROXY });
    expect(refused.status(), type).toBe(403);
  }
  // A made-up stamp alone changes nothing: the socket is still this machine's.
  const forged = await request.post("/api/arena/command", { data: mode, headers: { "x-arena-peer": "guess direct 10.0.0.9" } });
  expect(forged.status()).toBe(200);
  // What everyone may do still works from anywhere.
  expect((await request.post("/api/arena/command", { data: { type: "wake", deviceId: "e2e-security-op03" }, headers: VIA_PROXY })).status()).toBe(200);
});

test("the health route tells only this machine how full and how loaded the server is", async ({ request }) => {
  const local = await (await request.get("/api/health")).json();
  expect(local).toMatchObject({ status: "ok", mode: expect.any(String), clients: expect.any(Object), memory: expect.any(Object) });
  const remote = await (await request.get("/api/health", { headers: VIA_PROXY })).json();
  expect(Object.keys(remote).sort()).toEqual(["mode", "name", "status", "version"]);
});

test("a HEAD request to the event stream takes no place in it", async ({ request }) => {
  const before = (await (await request.get("/api/health")).json()).clients;
  for (let i = 0; i < 20; i++) {
    const res = await request.head(`/api/arena/events?role=${i % 2 ? "watch" : "booth"}`);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("text/event-stream");
  }
  // Give a stream that did subscribe time to show up.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect((await (await request.get("/api/health")).json()).clients).toEqual(before);
});

test("the image optimizer is off: nothing here uses it, and it would fetch any path for anyone", async ({ request }) => {
  const before = (await (await request.get("/api/health")).json()).clients;
  for (const url of ["/icon.svg", "/api/arena/events%231", "/api/matches/x/a.png%231"]) {
    const res = await request.get(`/_next/image?url=${url}&w=64&q=75`, { timeout: 5_000 });
    expect(res.status(), url).toBe(404);
  }
  expect((await (await request.get("/api/health")).json()).clients).toEqual(before);
});

test("dev scenes answer only this machine, and only JSON", async ({ request }) => {
  const body = { action: "pick" };
  expect((await request.post("/api/dev/scene", { data: body, headers: VIA_PROXY })).status()).toBe(404);
  expect((await request.post("/api/dev/scene", { data: body, headers: { host: "evil.example:3210" } })).status()).toBe(404);
  // What a form or a no-preflight fetch on another site can send.
  const plain = await request.post("/api/dev/scene", { headers: { "content-type": "text/plain" }, data: JSON.stringify(body) });
  expect(plain.status()).toBe(415);
  const big = await request.post("/api/dev/scene", { headers: { "content-type": "application/json" }, data: JSON.stringify({ ...body, pad: "x".repeat(5_000) }) });
  expect(big.status()).toBe(413);
  await scene(request, { action: "pick" });
  await scene(request, { action: "resume" });
});

test("a match is served without the name of its event, and unknown image names are plain 404s", async ({ request }) => {
  const { matches } = await (await request.get("/api/matches?limit=1")).json();
  const match = await (await request.get(`/api/matches/${matches[0].id}`)).json();
  expect(match).not.toHaveProperty("eventName");
  for (const file of ["__proto__", "constructor", "toString", "c.png", "a.png%00"]) {
    expect((await request.get(`/api/matches/${matches[0].id}/${file}`)).status(), file).toBe(404);
  }
  // A played match's drawing never changes. A seeded recording's id can mean a new drawing later.
  const seeded = (await request.get(`/api/matches/${matches[0].id}/a.png`)).headers()["cache-control"];
  expect(seeded).toBe(matches[0].id.startsWith("m") ? "public, max-age=31536000, immutable" : "public, max-age=86400");
});
