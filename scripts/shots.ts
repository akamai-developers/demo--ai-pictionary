/**
 * npm run shots
 *
 * Captures every booth scene at 1920x1080 and 3840x2160 into screenshots/,
 * a 25% copy of the key 1080p scenes for the 20-foot test, and a contact
 * sheet of every 1080p scene (screenshots/contact.png).
 *
 * Scenes come from the dev scene freezer (POST /api/dev/scene): the arena
 * plays a recording and stops at an exact moment, so each capture is a
 * real state of a real match.
 *
 * Starts its own dev server on port 3210 (replay mode, DEV_SCENES=1,
 * DATA_DIR=data/shots) and stops it when done. Set SHOTS_URL to use a
 * server that is already running; it must have DEV_SCENES=1.
 *
 *   npm run shots                       every scene
 *   npm run shots -- --scenes pick,draw-mid
 *   npm run shots -- --motion           also frame sequences: a tap starting a match, and judge to gallery
 *   npm run shots -- --motion payoff    only one of them (tap or payoff)
 */

import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";

const OUT_DIR = path.resolve("screenshots");
const PORT = 3210;
/** Time for entrances and stroke animations to finish before a capture. */
const SETTLE_MS = 1_600;

const SIZES = [
  { name: "1080p", width: 1920, height: 1080 },
  { name: "4k", width: 3840, height: 2160 },
] as const;

type Mode = "live" | "replay";

type SceneRequest =
  | { action: "pick"; mode?: Mode }
  | { action: "resume" }
  | { action: "play"; replayId?: string; attract?: boolean; mode?: Mode }
  | {
      action: "freeze";
      replayId?: string;
      phase: string;
      atMs?: number;
      attract?: boolean;
      dnf?: "a" | "b";
      queue?: string[];
      votes?: { a: number; b: number };
      board?: "shift";
      mode?: Mode;
    };

interface Scene {
  name: string;
  request: SceneRequest;
  /** Also write a 25% copy for the 20-foot test. */
  small?: boolean;
  /** Wait this long after the scene shows before the capture. Default SETTLE_MS. */
  settleMs?: number;
  /** Runs in each page after the scene is set, before the capture. */
  prepare?: (page: Page, baseUrl: string) => Promise<void>;
  /** `prepare` resumes the arena: only the first page waits for the frozen moment; `prepare` waits for the rest. */
  resumes?: boolean;
  /** Runs after the capture, to leave the page as it was. */
  cleanup?: (page: Page) => Promise<void>;
}

/**
 * For a scene frozen near the end of a reveal: lets the reveal's entrances
 * finish, resumes the arena once, and waits for `phase`.
 */
let resumedFor: string | null = null;
function playInto(phase: "gallery" | "pick"): (page: Page, baseUrl: string) => Promise<void> {
  return async (page, baseUrl) => {
    const match = await page.getByTestId("booth").getAttribute("data-match");
    if (match && resumedFor !== match) {
      resumedFor = match;
      await page.waitForTimeout(2_600);
      await scene(baseUrl, { action: "resume" });
    }
    await page.locator(`[data-testid="booth"][data-phase="${phase}"]`).waitFor({ timeout: 15_000 });
  };
}

const SCENES: Scene[] = [
  { name: "pick", request: { action: "pick" }, small: true },
  {
    name: "architecture",
    small: true,
    request: { action: "pick" },
    prepare: (page) => page.getByRole("tab", { name: "Architecture" }).click(),
    cleanup: (page) => page.getByRole("tab", { name: "Arena", exact: true }).click(),
  },
  { name: "countdown", request: { action: "freeze", replayId: "taj-mahal", phase: "countdown", atMs: 500 }, small: true },
  { name: "landmark", request: { action: "freeze", replayId: "taj-mahal", phase: "draw", atMs: 12_000 }, small: true },
  {
    name: "pick-remix",
    // The remix builder shows in live mode only. Live needs a key: the shots server has a fake one, and the scene makes no API calls.
    request: { action: "pick", mode: "live" },
    prepare: async (page) => {
      const open = page.getByTestId("open-remix");
      if (await open.isVisible()) {
        await open.click();
        await page.getByTestId("subject-pelican").click();
      }
    },
    cleanup: async (page) => {
      const close = page.getByTestId("close-remix");
      if (await close.isVisible()) await close.click();
    },
  },
  { name: "draw-start", request: { action: "freeze", replayId: "trex-ramen", phase: "draw", atMs: 520 } },
  { name: "draw-thinking", request: { action: "freeze", replayId: "fox-headphones", phase: "draw", atMs: 3_000, dnf: "b" } },
  { name: "draw-early", request: { action: "freeze", replayId: "pelican-bicycle", phase: "draw", atMs: 4_000 } },
  { name: "draw-mid", request: { action: "freeze", replayId: "astronaut-dog", phase: "draw", atMs: 9_000 }, small: true },
  { name: "draw-one-done", request: { action: "freeze", replayId: "giraffe-balloon", phase: "draw", atMs: 16_000 } },
  { name: "draw-dnf", request: { action: "freeze", replayId: "giraffe-balloon", phase: "draw", atMs: 10_000, dnf: "a" } },
  {
    name: "draw-queue",
    request: { action: "freeze", replayId: "raccoon-pizza", phase: "draw", atMs: 6_000, queue: ["octopus-drums", "snail-rocket", "llama-laptop"] },
  },
  { name: "judge-typing", request: { action: "freeze", replayId: "trex-ramen", phase: "judge", atMs: 2_500 }, settleMs: 650 },
  { name: "judge", request: { action: "freeze", replayId: "trex-ramen", phase: "judge", atMs: 2_500 }, small: true, settleMs: 2_600 },
  { name: "judge-match", request: { action: "freeze", replayId: "lighthouse-storm", phase: "judge", atMs: 2_500 }, settleMs: 2_600 },
  { name: "vote", request: { action: "freeze", replayId: "lighthouse-storm", phase: "vote", atMs: 3_000 }, small: true, settleMs: 2_200 },
  { name: "vote-tally", request: { action: "freeze", replayId: "giraffe-balloon", phase: "vote", atMs: 4_000, votes: { a: 3, b: 5 } }, settleMs: 2_200 },
  { name: "reveal", request: { action: "freeze", replayId: "lighthouse-storm", phase: "reveal", atMs: 1_500 }, small: true, settleMs: 1_700 },
  {
    name: "reveal-crowd",
    request: { action: "freeze", replayId: "giraffe-balloon", phase: "reveal", atMs: 2_000, votes: { a: 2, b: 5 }, board: "shift" },
    settleMs: 2_400,
  },
  { name: "reveal-dnf", request: { action: "freeze", replayId: "giraffe-balloon", phase: "reveal", atMs: 1_500, dnf: "b" }, settleMs: 2_400 },
  // The gallery scenes play into the gallery for real: a scene arrives as one burst of events, so freezing in the
  // gallery would replay every entrance of the match. They freeze near the end of the reveal, let its entrances
  // finish, and resume; the 4K capture comes later in the same run.
  { name: "gallery-flight", request: { action: "freeze", replayId: "lighthouse-storm", phase: "reveal", atMs: 5_400 }, prepare: playInto("gallery"), resumes: true, settleMs: 420 },
  { name: "gallery", request: { action: "freeze", replayId: "lighthouse-storm", phase: "reveal", atMs: 5_400 }, prepare: playInto("gallery"), resumes: true, settleMs: 2_000 },
  // The picker after a player's match: the winner is in the film strip and the board has moved.
  { name: "pick-after", request: { action: "freeze", replayId: "lighthouse-storm", phase: "reveal", atMs: 5_400 }, prepare: playInto("pick"), resumes: true, settleMs: 1_400 },
  { name: "attract", request: { action: "freeze", replayId: "whale-city", phase: "draw", atMs: 6_000, attract: true }, small: true },
  { name: "attract-vote", request: { action: "freeze", replayId: "whale-city", phase: "vote", atMs: 2_000, attract: true }, settleMs: 2_200 },
  {
    name: "operator",
    request: { action: "freeze", replayId: "astronaut-dog", phase: "draw", atMs: 9_000 },
    prepare: async (page) => {
      await page.keyboard.press("Control+k");
      await page.getByTestId("operator").waitFor();
    },
    cleanup: async (page) => {
      await page.keyboard.press("Escape");
      await page.getByTestId("operator").waitFor({ state: "detached" });
    },
  },
];

function flag(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return null;
  const value = process.argv[i + 1];
  return value && !value.startsWith("--") ? value : "";
}

async function waitForHealth(baseUrl: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy in ${timeoutMs / 1000}s`);
}

/** The shots server's own build folder, cleared each run: see `distDir` in next.config.ts. */
const DIST_DIR = ".next-shots";

function startServer(): ChildProcess {
  rmSync(DIST_DIR, { recursive: true, force: true });
  // On this machine only (-H 127.0.0.1): the dev scene route is open on this server.
  const child = spawn("npx", ["next", "dev", "-p", String(PORT), "-H", "127.0.0.1"], {
    env: {
      ...process.env,
      DEMO_MODE: "replay",
      PORT: String(PORT),
      // Its own data folder, so screenshots never write to ./data.
      DATA_DIR: "data/shots",
      DEV_SCENES: "1",
      NEXT_DIST_DIR: DIST_DIR,
      // Never the real key: shell values beat .env. A scene can switch the arena to live (the
      // remix builder needs it), and a live arena with the real key would spend it. Port 9 is
      // the discard port: nothing answers.
      AKAMAI_API_KEY: "shots-fake-key",
      AKAMAI_BASE_URL: "http://127.0.0.1:9/v1",
      ADMIN_TOKEN: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
  return child;
}

function stopServer(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    // The dev server spawns workers. Kill the whole process group.
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
}

async function scene(baseUrl: string, request: SceneRequest): Promise<{ matchId: string | null; phase: string; mode: Mode }> {
  // Every scene is in replay mode unless it asks for live.
  const withMode = request.action === "resume" ? request : { mode: "replay", ...request };
  const res = await fetch(`${baseUrl}/api/dev/scene`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(withMode),
  });
  if (res.status === 404) {
    throw new Error("The server has no dev scenes for this request. Start it with DEV_SCENES=1 (next dev only), and reach it as localhost: the route answers this machine only.");
  }
  const body = (await res.json()) as { ok: boolean; matchId: string | null; phase: string; mode: Mode; error?: string };
  if (!body.ok) throw new Error(`Scene ${JSON.stringify(request)} failed: ${body.error}`);
  return body;
}

async function openBooth(browser: Browser, baseUrl: string, size: (typeof SIZES)[number]): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 1 });
  // Not "networkidle": the booth keeps its event stream open by design.
  await page.goto(`${baseUrl}/`, { waitUntil: "load" });
  await page.locator('[data-testid="booth"][data-connection="open"]').waitFor({ timeout: 30_000 });
  await page.evaluate(() => document.fonts.ready);
  return page;
}

/** Waits until the page shows the scene's phase, match, and mode. */
async function showing(page: Page, state: { matchId: string | null; phase: string; mode?: Mode }): Promise<void> {
  const mode = state.mode ? `[data-mode="${state.mode}"]` : "";
  await page.locator(`[data-testid="booth"][data-phase="${state.phase}"][data-match="${state.matchId ?? ""}"]${mode}`).waitFor({ timeout: 15_000 });
}

/** Renders PNGs side by side in a browser page and screenshots it. */
async function compose(browser: Browser, files: string[], target: string, columns: number, width: number, height: number): Promise<void> {
  const images = await Promise.all(files.map(async (file) => ({ name: path.basename(file, ".png"), data: (await fs.readFile(file)).toString("base64") })));
  const rows = Math.ceil(images.length / columns);
  const label = 26;
  const page = await browser.newPage({ viewport: { width: columns * width, height: rows * (height + label) }, deviceScaleFactor: 1 });
  const cells = images
    .map(
      (image) =>
        `<figure style="margin:0;width:${width}px"><img style="width:${width}px;height:${height}px;display:block;object-fit:cover;object-position:top" src="data:image/png;base64,${image.data}"><figcaption style="height:${label}px;font:14px/26px monospace;color:#cfd8e6;padding-left:8px">${image.name}</figcaption></figure>`,
    )
    .join("");
  await page.setContent(`<html><body style="margin:0;background:#000;display:grid;grid-template-columns:repeat(${columns},${width}px)">${cells}</body></html>`);
  await page.waitForLoadState("load");
  await page.screenshot({ path: target, fullPage: true });
  await page.close();
}

/** A tap on a card in real time: the picker hands over to the bays, then the first strokes. */
async function captureTap(browser: Browser, baseUrl: string): Promise<string[]> {
  const dir = path.join(OUT_DIR, "motion");
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  await scene(baseUrl, { action: "pick" });
  const page = await openBooth(browser, baseUrl, SIZES[0]);
  await showing(page, { phase: "pick", matchId: null });
  await page.waitForTimeout(800);
  await scene(baseUrl, { action: "resume" });
  const card = page.getByTestId("prompt-card").first();
  await card.click();
  await page.getByTestId("play-match").click();
  const frames: string[] = [];
  const times = [0, 120, 240, 360, 480, 600, 800, 1000, 1400, 2000, 2600, 3200, 4000, 5000, 6500, 8000];
  const start = Date.now();
  for (const t of times) {
    const wait = start + t - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
    const file = path.join(dir, `frame-${String(t).padStart(5, "0")}ms.png`);
    await page.screenshot({ path: file });
    frames.push(file);
  }
  await page.close();
  await scene(baseUrl, { action: "pick" });
  const sheet = path.join(dir, "contact.png");
  await compose(browser, frames, sheet, 4, 480, 270);
  return [...frames, sheet];
}

/**
 * The end of a match in real time: guesses type out and stamp, the vote
 * opens, a tap on bay B ends it, the names flip, the winner lands, and the
 * drawing flies to the film strip. Frames go to screenshots/motion-payoff/.
 */
async function capturePayoff(browser: Browser, baseUrl: string): Promise<string[]> {
  const dir = path.join(OUT_DIR, "motion-payoff");
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  const state = await scene(baseUrl, { action: "freeze", replayId: "giraffe-balloon", phase: "judge", atMs: 0 });
  const page = await openBooth(browser, baseUrl, SIZES[0]);
  await showing(page, state);
  await page.waitForTimeout(300);
  await scene(baseUrl, { action: "resume" });
  const frames: string[] = [];
  const start = Date.now();
  let voted = false;
  const shot = async (label: string) => {
    const t = Date.now() - start;
    const file = path.join(dir, `frame-${String(t).padStart(5, "0")}ms-${label}.png`);
    await page.screenshot({ path: file });
    frames.push(file);
  };
  // About every 400 ms through judge and vote, faster around the reveal, until the picker is back.
  while (Date.now() - start < 30_000) {
    const phase = await page.getByTestId("booth").getAttribute("data-phase");
    if (phase === "pick") break;
    await shot(phase ?? "unknown");
    if (phase === "vote" && !voted) {
      await page.waitForTimeout(1_200);
      await shot("vote");
      await page.getByTestId("vote-b").click();
      voted = true;
      continue;
    }
    await page.waitForTimeout(phase === "reveal" || phase === "gallery" ? 180 : 380);
  }
  await page.close();
  await scene(baseUrl, { action: "pick" });
  const sheet = path.join(dir, "contact.png");
  await compose(browser, frames, sheet, 6, 480, 270);
  return [...frames, sheet];
}

async function main(): Promise<void> {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const only = flag("scenes");
  const scenes = only ? SCENES.filter((s) => only.split(",").includes(s.name)) : SCENES;
  const external = process.env.SHOTS_URL;
  const baseUrl = external ?? `http://localhost:${PORT}`;
  const server = external ? null : startServer();
  let browser: Browser | null = null;
  const written: string[] = [];
  try {
    await waitForHealth(baseUrl, 120_000);
    // Freeze before any page connects, so attract mode cannot start a match first.
    await scene(baseUrl, { action: "pick" });
    browser = await chromium.launch();
    const pages = [];
    for (const size of SIZES) pages.push({ size, page: await openBooth(browser, baseUrl, size) });

    const contact: string[] = [];
    for (const s of scenes) {
      const state = await scene(baseUrl, s.request);
      for (const [i, { size, page }] of pages.entries()) {
        // A scene that resumes has moved on by the time later pages are captured; its prepare waits for the phase.
        if (!s.resumes || i === 0) await showing(page, state);
        await s.prepare?.(page, baseUrl);
        await page.waitForTimeout(s.settleMs ?? SETTLE_MS);
        const file = path.join(OUT_DIR, `${s.name}-${size.name}.png`);
        await page.screenshot({ path: file });
        written.push(file);
        if (size.name === "1080p") contact.push(file);
        await s.cleanup?.(page);
      }
      if (s.small) {
        const small = path.join(OUT_DIR, `${s.name}-1080p-25pct.png`);
        await compose(browser, [path.join(OUT_DIR, `${s.name}-1080p.png`)], small, 1, 480, 270);
        written.push(small);
      }
      console.log(`scene ${s.name}: ${state.phase}, ${state.mode}${state.matchId ? ` (${state.matchId})` : ""}`);
    }
    for (const { page } of pages) await page.close();
    if (contact.length > 1) {
      const sheet = path.join(OUT_DIR, "contact.png");
      await compose(browser, contact, sheet, 3, 640, 360);
      written.push(sheet);
    }
    const motion = flag("motion");
    if (motion !== null) {
      if (motion !== "payoff") written.push(...(await captureTap(browser, baseUrl)));
      if (motion !== "tap") written.push(...(await capturePayoff(browser, baseUrl)));
    }
    // Leave a shared server in replay mode, running normally.
    if (external) {
      await scene(baseUrl, { action: "pick" });
      await scene(baseUrl, { action: "resume" });
    }
    for (const file of written) console.log(`wrote ${path.relative(process.cwd(), file)}`);
  } finally {
    await browser?.close();
    if (server) stopServer(server);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
