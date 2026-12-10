/**
 * npm run media
 *
 * Records one full match on the booth screen for the README: prompt selection,
 * Play, the countdown, both drawings, the judge's guesses, a vote, the reveal, and
 * the winner flying into the gallery. Writes into docs/media/:
 *
 *   demo.mp4   the whole match, 1280x720, 30 fps
 *   demo.gif   the payoff (judge to reveal), 960 px wide, for the top of the README
 *   hero.jpg   the reveal at 1920x1080
 *
 * Builds and starts the app on port 3210 in replay mode with an empty data
 * folder. Frames come from Chromium's screencast and are encoded with
 * ffmpeg, which must be on the PATH.
 *
 *   npm run media
 *   npm run media -- --no-build             reuse the last build in .next-check
 *   npm run media -- --card fox-headphones  any card with a recording (default taj-mahal)
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Page } from "@playwright/test";
import { buildNext, portFree, startNext, stopNext, waitForHealth } from "./lib/server";

const OUT_DIR = path.resolve("docs/media");
const VIEWPORT = { width: 1920, height: 1080 };

function flag(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? null : (process.argv[i + 1] ?? null);
}

function ffmpeg(args: string[]): void {
  const run = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });
  if (run.status !== 0) throw new Error(`ffmpeg ${args.join(" ")} failed (exit ${run.status})`);
}

const phaseIs = (page: Page, phase: string, timeout = 90_000) =>
  page.locator(`[data-testid="booth"][data-phase="${phase}"]`).waitFor({ timeout });

async function main(): Promise<void> {
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) throw new Error("npm run media needs ffmpeg on the PATH.");
  if (!(await portFree())) throw new Error("Port 3210 is in use. Stop that server first.");
  const card = flag("card") ?? "taj-mahal";
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pictionary-media-"));
  const frameDir = path.join(work, "frames");
  fs.mkdirSync(frameDir);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const env = {
    AKAMAI_API_KEY: "",
    DEMO_MODE: "replay",
    EVENT_NAME: "demo",
    DATA_DIR: path.join(work, "data"),
  };
  if (!process.argv.includes("--no-build")) {
    console.log("Building...");
    await buildNext(env);
  }
  const server = startNext("start", env);
  const browser = await chromium.launch();
  const frames: { file: string; t: number }[] = [];
  const marks: Record<string, number> = {};
  try {
    await waitForHealth(server.baseUrl);
    const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    await page.goto(`${server.baseUrl}/`, { waitUntil: "load" });
    await page.locator('[data-testid="booth"][data-connection="open"]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    await phaseIs(page, "pick");
    // Deal until the card shows. Each deal is random among the cards with a recording.
    const target = page.locator(`[data-testid="prompt-card"][data-card="${card}"]`);
    for (let i = 0; i < 40 && !(await target.isVisible()); i++) {
      await page.getByTestId("shuffle").click();
      await page.waitForTimeout(700);
    }
    if (!(await target.isVisible())) throw new Error(`The card ${card} was never dealt. Does it have a recording?`);
    await page.waitForTimeout(1_200);

    const cdp = await page.context().newCDPSession(page);
    let writes: Promise<void>[] = [];
    cdp.on("Page.screencastFrame", ({ data, sessionId }) => {
      const file = path.join(frameDir, `${String(frames.length).padStart(5, "0")}.jpg`);
      frames.push({ file, t: Date.now() });
      writes.push(fs.promises.writeFile(file, Buffer.from(data, "base64")));
      void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height });
    const start = Date.now();
    const mark = (name: string) => (marks[name] = Date.now() - start);

    await page.waitForTimeout(1_400);
    mark("tap");
    await target.click();
    await page.getByTestId("play-match").click();
    await phaseIs(page, "draw");
    mark("draw");
    await phaseIs(page, "judge");
    mark("judge");
    await phaseIs(page, "vote");
    mark("vote");
    await page.waitForTimeout(2_200);
    await page.getByTestId("vote-a").click();
    await phaseIs(page, "reveal");
    mark("reveal");
    await page.waitForTimeout(2_600);
    await page.screenshot({ path: path.join(OUT_DIR, "hero.jpg"), type: "jpeg", quality: 88 });
    await phaseIs(page, "gallery");
    mark("gallery");
    await phaseIs(page, "pick");
    mark("pick");
    await page.waitForTimeout(1_500);
    await cdp.send("Page.stopScreencast");
    await Promise.all(writes);
    writes = [];
    await page.close();

    // The screencast sends a frame when the screen changes: each frame lasts until the next one.
    const list = frames
      .map((frame, i) => {
        const next = frames[i + 1]?.t ?? frame.t + 100;
        return `file '${frame.file}'\nduration ${((next - frame.t) / 1000).toFixed(3)}`;
      })
      .join("\n");
    fs.writeFileSync(path.join(work, "frames.txt"), `${list}\nfile '${frames[frames.length - 1].file}'\n`);
    const master = path.join(work, "master.mp4");
    const startS = (frames[0].t - start) / 1000;
    console.log(`Encoding ${frames.length} frames...`);
    ffmpeg(["-f", "concat", "-safe", "0", "-i", path.join(work, "frames.txt"), "-vf", "fps=30", "-c:v", "libx264", "-crf", "14", "-pix_fmt", "yuv420p", master]);
    ffmpeg([
      "-i", master,
      "-vf", "scale=1280:-2:flags=lanczos",
      "-c:v", "libx264", "-preset", "slow", "-crf", "24", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
      path.join(OUT_DIR, "demo.mp4"),
    ]);
    // The payoff for the GIF: from just before the judge speaks to the winner landing.
    const gifFrom = Math.max(0, marks.judge / 1000 - startS - 0.3);
    const gifTo = marks.reveal / 1000 - startS + 3.2;
    ffmpeg([
      "-ss", gifFrom.toFixed(2), "-to", gifTo.toFixed(2), "-i", master,
      "-vf", "fps=12,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle",
      path.join(OUT_DIR, "demo.gif"),
    ]);
  } finally {
    await browser.close();
    await stopNext(server);
    fs.rmSync(work, { recursive: true, force: true });
  }
  const size = (name: string) => `${(fs.statSync(path.join(OUT_DIR, name)).size / 1024 / 1024).toFixed(1)} MB`;
  const seconds = (name: string) => (marks[name] / 1000).toFixed(1);
  console.log(`Phases (s from the first frame): tap ${seconds("tap")}, judge ${seconds("judge")}, vote ${seconds("vote")}, reveal ${seconds("reveal")}, pick ${seconds("pick")}.`);
  console.log(`Wrote docs/media/demo.mp4 (${size("demo.mp4")}), demo.gif (${size("demo.gif")}), hero.jpg (${size("hero.jpg")}). ${frames.length} frames.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
