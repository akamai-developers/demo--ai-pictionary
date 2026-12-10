import { expect, test, type Page } from "@playwright/test";
import { openBooth, overflowing, scene, showing, tooSmallText } from "./scenes";

/** Regions that are on screen in every phase. */
const FRAME = ["brand", "phase-rail", "prompt", "stage", "leaderboard", "gallery", "status-dot"];
/** Regions of a match in progress. */
const MATCH = ["bay-a", "bay-b", "vs", "telemetry-a", "telemetry-b", "badge-a", "badge-b"];

test.afterAll(async ({ request }) => {
  // Leave the arena running normally for whatever runs next.
  await scene(request, { action: "pick" });
  await scene(request, { action: "resume" });
});

async function shapes(page: Page, side: "a" | "b"): Promise<number> {
  return page.locator(`[data-testid="bay-${side}"] svg.drawing [data-node]`).count();
}

test("health reports ok in replay mode", async ({ request }) => {
  const res = await request.get("/api/health");
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({ status: "ok", name: "AI Pictionary", mode: "replay" });
  expect(typeof body.version).toBe("string");
});

test("every region shows in pick and in a match, with no console errors and no outside requests", async ({ page, request, baseURL }) => {
  const errors: string[] = [];
  const outside: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return;
    if (url.origin !== new URL(baseURL!).origin) outside.push(req.url());
  });

  const pick = await scene(request, { action: "pick" });
  await openBooth(page);
  await showing(page, pick);
  for (const id of [...FRAME, "picker"]) await expect(page.getByTestId(id), id).toBeVisible();
  await expect(page.getByTestId("prompt-card")).toHaveCount(6);
  await expect(page.getByTestId("leaderboard-row")).toHaveCount(11);
  await expect(page.getByTestId("status-dot")).toHaveAttribute("data-mode", "replay");
  await expect(page.getByTestId("status-dot")).toHaveText("Replay");
  await expect(page.getByTestId("status-dot")).toHaveAttribute("aria-label", "Replay");
  await expect(page.getByText("Pick a prompt")).toBeVisible();

  const draw = await scene(request, { action: "freeze", replayId: "astronaut-dog", phase: "draw", atMs: 8_000 });
  await showing(page, draw);
  for (const id of [...FRAME, ...MATCH]) await expect(page.getByTestId(id), id).toBeVisible();
  await expect(page.getByTestId("picker")).toHaveCount(0);
  await expect(page.locator("text=Mystery model").first()).toBeVisible();
  await expect(page.getByTestId("prompt-text")).toHaveText(/An astronaut walking a dog/);

  await page.waitForTimeout(500);
  expect(errors).toEqual([]);
  expect(outside).toEqual([]);
});

test("selecting a card waits for Play, counts down, then both bays draw on 127.0.0.1", async ({ page, request, baseURL }) => {
  await scene(request, { action: "pick" });
  const url = new URL("/", baseURL);
  url.hostname = "127.0.0.1";
  await openBooth(page, url.href);
  await scene(request, { action: "resume" });
  await expect(page.getByTestId("picker")).toBeVisible();

  const play = page.getByRole("button", { name: "Play", exact: true });
  await expect(play).toBeDisabled();
  await page.getByTestId("open-studies").click();
  const portrait = page.getByRole("button", { name: /Mona Lisa/ });
  await portrait.click();
  await expect(portrait).toHaveAttribute("aria-pressed", "true");
  const card = page.getByRole("button", { name: /Taj Mahal/ });
  const prompt = (await card.locator("span").last().textContent())!.trim();
  await card.click();

  const booth = page.getByTestId("booth");
  await expect(card).toHaveAttribute("aria-pressed", "true");
  await expect(portrait).toHaveAttribute("aria-pressed", "false");
  await expect(booth).toHaveAttribute("data-phase", "pick");
  await play.click();
  await expect(booth).toHaveAttribute("data-phase", "countdown");
  await expect(page.getByTestId("match-countdown")).toContainText("3");
  // The card's text flies up into the headline: a copy on its own layer, gone once it lands.
  const flight = page.locator('[data-testid="prompt-flight"] > div');
  await expect(flight).toHaveCount(1);
  await expect(flight).toHaveCount(0);
  await expect(page.getByTestId("match-countdown").locator("strong")).toHaveText("2");
  await expect(page.getByTestId("match-countdown").locator("strong")).toHaveText("1");
  await expect(booth).toHaveAttribute("data-phase", "draw");
  await expect(page.getByTestId("prompt-text")).toBeVisible();
  await expect(page.getByTestId("prompt-text")).toContainText(prompt);
  await expect(page.getByTestId("picker")).toHaveCount(0);
  // Both drawings grow shape by shape.
  await expect.poll(() => shapes(page, "a"), { timeout: 20_000 }).toBeGreaterThan(3);
  await expect.poll(() => shapes(page, "b"), { timeout: 20_000 }).toBeGreaterThan(3);
  const before = await shapes(page, "a");
  await expect.poll(() => shapes(page, "a"), { timeout: 20_000 }).toBeGreaterThan(before);
  // The timer runs.
  const time = page.getByTestId("telemetry-a").locator("span", { hasText: /s$/ }).nth(1);
  const first = await time.textContent();
  await expect.poll(() => time.textContent()).not.toBe(first);
  // Shapes draw in: new ones carry an entrance animation.
  await expect(page.locator('[data-testid="bay-a"] svg.drawing :is(.ink-stroke, .ink-fade)').first()).toBeAttached({ timeout: 20_000 });
});

test("a page loaded mid-match shows the drawings at once, with no hydration errors", async ({ page, request }) => {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" || msg.type() === "warning") errors.push(msg.text());
  });
  page.on("pageerror", (err) => errors.push(err.message));
  const draw = await scene(request, { action: "freeze", replayId: "lighthouse-storm", phase: "draw", atMs: 12_000 });
  // The server renders the drawings into the HTML.
  const html = await (await request.get("/")).text();
  expect(html).toContain(`data-match="${draw.matchId}"`);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  expect(await shapes(page, "a")).toBeGreaterThan(5);
  await page.locator('[data-testid="booth"][data-connection="open"]').waitFor();
  await showing(page, draw);
  // Shapes that were already drawn do not draw themselves again.
  expect(await page.locator('[data-testid^="bay-"] svg.drawing .ink-stroke').count()).toBe(0);
  await page.waitForTimeout(500);
  expect(errors).toEqual([]);
});

test("the match centers both papers on the TV, above the film strip", async ({ page, request }) => {
  const draw = await scene(request, { action: "freeze", replayId: "astronaut-dog", phase: "draw", atMs: 9_000 });
  await openBooth(page);
  await showing(page, draw);
  for (const width of [1920, 3840]) {
    await page.setViewportSize({ width, height: width * 9 / 16 });
    const a = (await page.getByTestId("paper-a").boundingBox())!;
    const b = (await page.getByTestId("paper-b").boundingBox())!;
    expect(a.width).toBeGreaterThan(width * 0.38);
    expect(a.width).toBeCloseTo(a.height, 0);
    expect(a.width).toBeCloseTo(b.width, 0);
    expect(a.x).toBeCloseTo(width - b.x - b.width, 0);
    expect(a.y).toBeCloseTo(b.y, 0);
    const gallery = (await page.getByTestId("gallery").boundingBox())!;
    expect(gallery.y).toBeGreaterThan(a.y + a.height);
  }
});

test("visitors can explore the architecture while the booth match continues", async ({ page, request }) => {
  const vote = await scene(request, { action: "freeze", replayId: "giraffe-balloon", phase: "vote", atMs: 8_000 });
  await openBooth(page);
  const architecture = page.getByRole("tab", { name: "Architecture" });
  const arena = page.getByRole("tab", { name: "Arena", exact: true });
  await architecture.click();
  await expect(architecture).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: "How a match works" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "System map" })).toBeVisible();
  await expect(page.getByRole("img", { name: /Recorded drawing by/ })).toHaveCount(2);
  await page.getByText("Drawing models (11)").click();
  await expect(page.getByRole("tabpanel", { name: "Architecture" }).getByText("Qwen 3.5 9B")).toBeVisible();
  await page.getByText("Drawing models (11)").click();
  await page.getByText("Tools & test harness").click();
  await expect(page.getByText(/Playwright drives/)).toBeVisible();
  await expect(page.getByTestId("stage")).toBeHidden();
  await page.reload();
  await expect(architecture).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("booth")).toHaveAttribute("data-connection", "open");
  await scene(request, { action: "resume" });
  await showing(page, { ...vote, phase: "reveal" });
  await architecture.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(arena).toBeFocused();
  await expect(page.getByTestId("badge-a")).toHaveAttribute("data-flipped", "1");
  await expect(page.getByTestId("paper-a")).toBeVisible();
  await expect(page.getByTestId("booth")).toHaveAttribute("data-match", vote.matchId!);
});

test("prompts picked during a match line up as up next", async ({ page, request }) => {
  const draw = await scene(request, { action: "freeze", replayId: "raccoon-pizza", phase: "draw", atMs: 4_000, queue: ["octopus-drums", "snail-rocket"] });
  await openBooth(page);
  await showing(page, draw);
  await expect(page.getByTestId("up-next")).toContainText("An octopus playing the drums");
  await expect(page.getByTestId("up-next")).toContainText("+1");
  await scene(request, { action: "pick" });
  await expect(page.getByTestId("up-next")).toHaveCount(0);
});

test("drawings are React elements from sanitized ops, with ids unique to the match and side", async ({ page, request }) => {
  const draw = await scene(request, { action: "freeze", replayId: "lighthouse-storm", phase: "draw", atMs: 12_000 });
  await openBooth(page);
  await showing(page, draw);
  const report = await page.evaluate(() => {
    const svgs = Array.from(document.querySelectorAll('[data-testid^="bay-"] svg.drawing'));
    const ids = svgs.flatMap((svg) => Array.from(svg.querySelectorAll("[id]"), (el) => el.id));
    const banned = svgs.flatMap((svg) => Array.from(svg.querySelectorAll("script, foreignObject, image, iframe, a, style, animate, set"), (el) => el.tagName));
    const handlers = svgs.flatMap((svg) => Array.from(svg.querySelectorAll("*")).flatMap((el) => el.getAttributeNames().filter((name) => name.startsWith("on"))));
    return { ids, banned, handlers };
  });
  expect(report.banned).toEqual([]);
  expect(report.handlers).toEqual([]);
  for (const id of report.ids) expect(id.startsWith(`${draw.matchId}-`)).toBe(true);
  expect(new Set(report.ids).size).toBe(report.ids.length);
});

test("a tap during an attract match opens the picker", async ({ page, request }) => {
  await openBooth(page);
  const attract = await scene(request, { action: "play", replayId: "whale-city", attract: true });
  await showing(page, attract);
  await expect(page.getByTestId("booth")).toHaveAttribute("data-attract", "1");
  await expect(page.getByTestId("tap-to-play")).toBeVisible();
  await page.getByTestId("stage").click({ position: { x: 200, y: 200 } });
  await expect(page.getByTestId("booth")).toHaveAttribute("data-phase", "pick");
  await expect(page.getByTestId("picker")).toBeVisible();
});

test("shuffle deals six new cards", async ({ page, request }) => {
  await scene(request, { action: "pick" });
  await openBooth(page);
  const ids = () => page.getByTestId("prompt-card").evaluateAll((cards) => cards.map((card) => card.getAttribute("data-card")));
  const before = await ids();
  await page.getByTestId("shuffle").click();
  await expect.poll(async () => (await ids()).join(",")).not.toBe(before.join(","));
  const after = await ids();
  expect(after).toHaveLength(6);
  // In replay mode every card dealt has a recording, so the match plays what was picked.
  const health = await (await request.get("/api/health")).json();
  expect(health.mode).toBe("replay");
});

test("a side that does not finish gets the did-not-finish card, not an error", async ({ page, request }) => {
  const draw = await scene(request, { action: "freeze", replayId: "giraffe-balloon", phase: "draw", atMs: 10_000, dnf: "a" });
  await openBooth(page);
  await showing(page, draw);
  await expect(page.getByTestId("dnf-a")).toBeVisible();
  await expect(page.getByTestId("dnf-a")).toContainText("Did not finish");
  await expect(page.getByTestId("status-a")).toHaveAttribute("data-status", "dnf");
  await expect(page.getByTestId("bay-b")).toHaveAttribute("data-status", "drawing");
});

test("rem scales with the viewport: 16px at 1080p, 32px at 4K", async ({ page }) => {
  await openBooth(page);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("16px");
  await page.setViewportSize({ width: 3840, height: 2160 });
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
});

test("a still mouse pointer hides after a few seconds and comes back when the mouse moves", async ({ page }) => {
  await openBooth(page);
  const cursor = () => page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="stage"]')!).cursor);
  await page.mouse.move(400, 400);
  await expect(page.locator("html:not([data-cursor])")).toHaveCount(1);
  expect(await cursor()).not.toBe("none");
  await expect(page.locator('html[data-cursor="hidden"]')).toHaveCount(1, { timeout: 6000 });
  expect(await cursor()).toBe("none");
  await page.mouse.move(420, 420);
  await expect(page.locator("html:not([data-cursor])")).toHaveCount(1);
  expect(await cursor()).not.toBe("none");
});

test("the 120 x 67.5rem canvas fits other aspect ratios without overflow", async ({ page }) => {
  await openBooth(page);
  for (const size of [
    { width: 1920, height: 1200 },
    { width: 2560, height: 1080 },
    { width: 1440, height: 900 },
    { width: 1920, height: 969 },
  ]) {
    await page.setViewportSize(size);
    const box = await page.getByTestId("booth").boundingBox();
    expect(box, JSON.stringify(size)).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(-0.5);
    expect(box!.y).toBeGreaterThanOrEqual(-0.5);
    expect(box!.x + box!.width).toBeLessThanOrEqual(size.width + 0.5);
    expect(box!.y + box!.height).toBeLessThanOrEqual(size.height + 0.5);
  }
});

test("no visible text on the booth screen is smaller than 1.125rem, in any phase", async ({ page, request }) => {
  await scene(request, { action: "pick" });
  await openBooth(page);
  expect(await tooSmallText(page), "pick").toEqual([]);
  for (const [name, body] of [
    ["thinking", { action: "freeze", replayId: "fox-headphones", phase: "draw", atMs: 3_000, dnf: "b" }],
    ["one done", { action: "freeze", replayId: "giraffe-balloon", phase: "draw", atMs: 16_000 }],
    ["judge", { action: "freeze", replayId: "lighthouse-storm", phase: "judge", atMs: 1_500 }],
    ["attract", { action: "freeze", replayId: "whale-city", phase: "draw", atMs: 6_000, attract: true }],
  ] as const) {
    const state = await scene(request, body);
    await showing(page, state);
    await page.waitForTimeout(800);
    expect(await tooSmallText(page), name).toEqual([]);
  }
});

test("panels do not overflow their boxes", async ({ page, request }) => {
  await scene(request, { action: "pick" });
  await openBooth(page);
  await page.waitForTimeout(700);
  expect(await overflowing(page, ["picker", "leaderboard", "gallery", "prompt"])).toEqual([]);
  const draw = await scene(request, { action: "freeze", replayId: "giraffe-balloon", phase: "draw", atMs: 16_000 });
  await showing(page, draw);
  await page.waitForTimeout(900);
  expect(await overflowing(page, ["telemetry-a", "telemetry-b", "badge-a", "badge-b", "stage", "prompt"])).toEqual([]);
});

test("pages other than the booth keep the normal 16px rem on a small screen", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true });
  const page = await context.newPage();
  const res = await page.goto("/this-page-does-not-exist");
  expect(res?.status()).toBe(404);
  await expect(page.getByText("Nothing to see here.")).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("16px");
  await context.close();
});
