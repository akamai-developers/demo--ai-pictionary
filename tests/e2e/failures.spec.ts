import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { scene } from "./scenes";

/**
 * Failure injection through the real stack: the booth page, the event
 * stream, the arena, the OpenAI SDK, and real sockets to a fake inference
 * API (tests/fake-api) that fails on command. Each test switches the booth
 * to live, sets a fault, plays a match, and checks that the screen stays
 * clean: no error text, no broken image, no spinner, no console error, no
 * failed request, and the match ends in a designed state. A screenshot of
 * each case lands in test-results/failures/ for review.
 *
 * The arena-level rules behind each case are unit tested in
 * tests/unit/arena-failures.test.ts and tests/unit/fake-api.test.ts.
 */

const FAKE_API = "http://127.0.0.1:3211";
const PROMPT = "A pelican riding a bicycle";

/** Words only an error message would put on screen. */
const ERROR_WORDS = /\b(error|errors|exception|terminated|econn\w*|socket|timeout|timed out|rate limit|http \d{3}|status \d{3}|undefined|nan|null|failed)\b/i;

test.describe.configure({ mode: "serial" });

let page: Page;
const seen = { console: [] as string[], failed: [] as string[], status: [] as string[] };
let device = 0;

async function faults(request: APIRequestContext, body: Record<string, unknown>) {
  const res = await request.post(`${FAKE_API}/__faults`, { data: body });
  expect(res.ok()).toBe(true);
}

async function apiCounts(request: APIRequestContext): Promise<Record<string, number>> {
  return (await (await request.get(`${FAKE_API}/__faults`)).json()).counts;
}

async function command(request: APIRequestContext, body: Record<string, unknown>) {
  return request.post("/api/arena/command", { data: { deviceId: `e2e-failures-${String(device++).padStart(4, "0")}`, ...body } });
}

/** Live mode with these faults, then a player's pick. Returns the live match's id. */
async function playLive(request: APIRequestContext, fault: Record<string, unknown>): Promise<string> {
  await faults(request, { paceMs: 8, ...fault });
  await scene(request, { action: "resume" });
  expect((await command(request, { type: "setMode", mode: "live" })).status()).toBe(200);
  await expect(page.getByTestId("status-dot")).toHaveAttribute("data-mode", "live");
  const res = await command(request, { type: "pick", cardId: "pelican-bicycle" });
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({ ok: true, result: "started" });
  return body.matchId as string;
}

const booth = () => page.getByTestId("booth");
const shapes = (side: "a" | "b") => page.locator(`[data-testid="bay-${side}"] svg.drawing [data-node]`).count();

/** Each bay shows a drawing or the designed did-not-finish card, never an empty paper. */
async function expectBaysFilled(): Promise<void> {
  for (const side of ["a", "b"] as const) {
    const drawn = await shapes(side);
    const dnf = await page.getByTestId(`dnf-${side}`).count();
    expect(drawn > 0 || dnf > 0, `bay ${side}: ${drawn} shapes, ${dnf} dnf cards`).toBe(true);
  }
}

/** Taps a drawing when the vote is open (the booth's tap ends it at once), then waits for the names. */
async function finish(): Promise<void> {
  await expect(booth()).toHaveAttribute("data-phase", /vote|reveal/, { timeout: 30_000 });
  if ((await booth().getAttribute("data-phase")) === "vote") await page.getByTestId("vote-a").click();
  await expect(booth()).toHaveAttribute("data-phase", "reveal");
  await expect(page.getByTestId("name-a")).toBeVisible();
  await expect(page.getByTestId("name-b")).toBeVisible();
}

/** Problems a stranger could see. Text inside drawings and the reasoning ticker is the models' own. */
async function screenProblems(): Promise<string[]> {
  return page.evaluate((pattern) => {
    const words = new RegExp(pattern, "i");
    const problems: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      const text = walker.currentNode.textContent?.trim();
      if (!text || !el || el.closest("svg.drawing, [data-testid^='reasoning-']") || el.getClientRects().length === 0) continue;
      if (words.test(text)) problems.push(`text "${text.slice(0, 80)}"`);
    }
    for (const img of Array.from(document.images)) {
      if (img.closest("[data-testid='gallery-flight']") || img.getClientRects().length === 0) continue;
      if (!img.complete || img.naturalWidth === 0) problems.push(`image not loaded: ${img.getAttribute("src")}`);
    }
    if (document.querySelector("[role='progressbar'], .animate-spin")) problems.push("a spinner");
    return problems;
  }, ERROR_WORDS.source);
}

/** A screenshot of the moment, for review: test-results/failures/<name>.png. */
async function snap(name: string): Promise<void> {
  await page.screenshot({ path: `test-results/failures/${name}.png` });
}

async function expectClean(): Promise<void> {
  expect(await screenProblems()).toEqual([]);
  expect(seen.console, "console errors").toEqual([]);
  expect(seen.failed, "failed requests").toEqual([]);
  expect(seen.status, "error responses").toEqual([]);
}

test.beforeAll(async ({ browser, request }) => {
  await scene(request, { action: "pick" });
  page = await browser.newPage();
  page.on("console", (msg) => {
    if (msg.type() === "error") seen.console.push(msg.text());
  });
  page.on("pageerror", (err) => seen.console.push(err.message));
  page.on("requestfailed", (req) => seen.failed.push(`${req.url()} ${req.failure()?.errorText ?? ""}`));
  page.on("response", (res) => {
    if (res.status() >= 400) seen.status.push(`${res.status()} ${res.url()}`);
  });
  await page.goto("/", { waitUntil: "load" });
  await page.locator('[data-testid="booth"][data-connection="open"]').waitFor();
});

test.beforeEach(async ({ request }) => {
  await faults(request, {});
  await scene(request, { action: "pick" });
  await expect(booth()).toHaveAttribute("data-phase", "pick");
  seen.console = [];
  seen.failed = [];
  seen.status = [];
});

test.afterAll(async ({ request }) => {
  await faults(request, {});
  await command(request, { type: "setMode", mode: "replay" });
  await scene(request, { action: "pick" });
  await scene(request, { action: "resume" });
  await page.close();
});

for (const [name, fault, maxDraws] of [
  ["the API is down", { draw: "reset" }, 2],
  ["the key is rate limited", { draw: "429" }, 2],
  // An empty answer is retried once with another model first.
  ["every model answers empty", { draw: "empty" }, 3],
] as const) {
  test(`${name}: the same prompt plays from a recording at once, and the dot turns amber`, async ({ request }) => {
    const liveId = await playLive(request, fault);
    await expect(page.getByTestId("status-dot")).toHaveAttribute("data-mode", "replay");
    await expect.poll(() => booth().getAttribute("data-match")).not.toBe(liveId);
    await expect(booth()).toHaveAttribute("data-phase", "draw");
    await expect(page.getByTestId("prompt-text")).toContainText(PROMPT);
    await expect.poll(() => shapes("a"), { timeout: 20_000 }).toBeGreaterThan(2);
    await expect.poll(() => shapes("b"), { timeout: 20_000 }).toBeGreaterThan(2);
    await snap(`fallback-${fault.draw}`);
    const counts = await apiCounts(request);
    expect(counts.draw).toBeGreaterThanOrEqual(2);
    expect(counts.draw).toBeLessThanOrEqual(maxDraws);
    await expectClean();
  });
}

test("no model answers at all: both bays wait for the first token, then a recording plays", async ({ request }) => {
  const liveId = await playLive(request, { draw: "hang" });
  await expect(page.getByTestId("bay-a")).toHaveAttribute("data-status", "connecting");
  await expect(page.getByTestId("bay-b")).toHaveAttribute("data-status", "connecting");
  await page.waitForTimeout(3_000);
  await snap("hang-waiting");
  // Eight seconds of "Starting", never a did-not-finish card, then the recording.
  await expect.poll(() => booth().getAttribute("data-match"), { timeout: 15_000 }).not.toBe(liveId);
  await expect(page.getByTestId("dnf-a")).toHaveCount(0);
  await expect(page.getByTestId("status-dot")).toHaveAttribute("data-mode", "replay");
  await expect.poll(() => shapes("a"), { timeout: 20_000 }).toBeGreaterThan(2);
  await expectClean();
});

test("one model slow to start: that side starts over with another model, and the match stays live", async ({ request }) => {
  const liveId = await playLive(request, { draw: "slow", drawTimes: 1, slowMs: 20_000 });
  await expect(booth()).toHaveAttribute("data-phase", "judge", { timeout: 25_000 });
  expect(await booth().getAttribute("data-match")).toBe(liveId);
  await expectBaysFilled();
  await finish();
  expect((await apiCounts(request)).draw).toBe(3);
  await snap("slow-retried-reveal");
  await expect(page.getByTestId("status-dot")).toHaveAttribute("data-mode", "live");
  await expectClean();
});

test("the API dies mid-drawing: each side keeps what it drew and the next match switches to replay", async ({ request }) => {
  const liveId = await playLive(request, { draw: "midstream" });
  await expect(booth()).toHaveAttribute("data-phase", /judge|reveal/, { timeout: 20_000 });
  expect(await booth().getAttribute("data-match")).toBe(liveId);
  await expect(page.getByTestId("status-dot")).toHaveText("Live");
  await expect(booth()).toHaveAttribute("data-mode", "replay");
  await expectBaysFilled();
  await snap("midstream-judge");
  await finish();
  await expectClean();
});

test("garbage from one model: Did not finish on that side, no vote, and the other side wins", async ({ request }) => {
  await playLive(request, { draw: "garbage", drawTimes: 1 });
  await expect(booth()).toHaveAttribute("data-phase", "reveal", { timeout: 25_000 });
  const dnfSide = (await page.getByTestId("dnf-a").count()) > 0 ? "a" : "b";
  const other = dnfSide === "a" ? "b" : "a";
  await expect(page.getByTestId(`dnf-${dnfSide}`)).toContainText("Did not finish");
  await expect(page.getByTestId(`winner-${other}`)).toBeVisible();
  await expect(page.getByTestId(`decided-${other}`)).toHaveText("The other side did not finish");
  await page.waitForTimeout(1_200);
  await snap("garbage-reveal");
  await expect(page.getByTestId("status-dot")).toHaveAttribute("data-mode", "live");
  await expectClean();
});

test("every model thinks until its budget runs out: the ticker shows it, both did not finish, no winner", async ({ request }) => {
  await playLive(request, { draw: "think", paceMs: 25 });
  await expect(page.getByTestId("reasoning-a")).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(700);
  await snap("think-ticker");
  await expect(booth()).toHaveAttribute("data-phase", /judge|reveal/, { timeout: 20_000 });
  await expect(page.getByTestId("dnf-a")).toBeVisible();
  await expect(page.getByTestId("dnf-b")).toBeVisible();
  await expect(booth()).toHaveAttribute("data-phase", "reveal", { timeout: 10_000 });
  await expect(page.getByTestId("vs")).toContainText("No winner");
  // Nine letters must stay inside the 8rem seam, off both papers.
  await page.waitForTimeout(900);
  const seam = (await page.getByTestId("vs").boundingBox())!;
  const label = (await page.getByTestId("seam-result").boundingBox())!;
  expect(label.x).toBeGreaterThanOrEqual(seam.x - 1);
  expect(label.x + label.width).toBeLessThanOrEqual(seam.x + seam.width + 1);
  await page.waitForTimeout(1_200);
  await snap("think-reveal");
  // The canvas is always there; it fires only for a winner.
  expect(await page.getByTestId("confetti").getAttribute("data-fired")).not.toBe(await booth().getAttribute("data-match"));
  await expectClean();
});

test("the judge fails: both bubbles say No guess, and the match finishes", async ({ request }) => {
  await playLive(request, { judge: "500" });
  await expect(booth()).toHaveAttribute("data-phase", "judge", { timeout: 20_000 });
  await expect(page.getByTestId("guess-text")).toHaveCount(2);
  await expect(page.getByTestId("guess-text").first()).toHaveText("No guess");
  await expect(page.getByTestId("guess-text").last()).toHaveText("No guess");
  // No MATCH or MISS: the judge never saw the drawings.
  await page.waitForTimeout(1_500);
  await expect(page.getByTestId("stamp-a")).toHaveCount(0);
  await expect(page.getByTestId("stamp-b")).toHaveCount(0);
  await snap("judge-down");
  await finish();
  await expect(page.getByTestId("status-dot")).toHaveAttribute("data-mode", "live");
  await expectClean();
});

test("embeddings fail: the stamps still land, scored by word overlap", async ({ request }) => {
  await playLive(request, { embed: "500" });
  await expect(page.getByTestId("stamp-a")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("stamp-a")).toHaveAttribute("data-match", "1");
  await expect(page.getByTestId("stamp-b")).toHaveAttribute("data-match", "0");
  await page.waitForTimeout(800);
  await snap("embed-down");
  await finish();
  await expect(page.getByTestId("status-dot")).toHaveAttribute("data-mode", "live");
  await expectClean();
});
