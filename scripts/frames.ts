/**
 * npm run frames
 *
 * Frame times on the booth screen at 1920x1080 and 3840x2160, in Chromium,
 * on a production build. For each size it plays one real recorded match and
 * measures four moments: the picker at rest, the drawings streaming in, the
 * reveal (badges flip, confetti, the leaderboard moves), and the winning
 * drawing's flight into the film strip. It prints frames per second, the
 * 95th and 99th percentile frame time, and the share of frames slower than
 * 20 ms (under 50 fps), and lists the scripts behind any long frame.
 * Results go to test-results/frames/frames.json.
 *
 * Headless Chromium on a machine without a GPU draws every pixel on the
 * CPU, so the 4K numbers here are a floor: a laptop GPU does better. Work
 * on the main thread (React, layout, the booth's frame loops) costs the
 * same either way.
 *
 *   npm run frames
 *   npm run frames -- --no-build      reuse the last build in .next-check
 *   npm run frames -- --sizes 4k      one size (1080p, 4k)
 *
 * Port 3210 must be free.
 */

import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { buildNext, portFree, startNext, stopNext, waitForHealth } from "./lib/server";

const OUT_DIR = path.resolve("test-results/frames");
const SIZES = [
  { name: "1080p", width: 1920, height: 1080 },
  { name: "4k", width: 3840, height: 2160 },
] as const;
/** A rich recording: gradients, rain, lightning, about 60 shapes a side. */
const CARD = "lighthouse-storm";

interface LongFrame {
  start: number;
  duration: number;
  blocking: number;
  scripts: { source: string; fn: string; duration: number }[];
}

interface WindowStats {
  moment: string;
  seconds: number;
  frames: number;
  fps: number;
  p50: number;
  p95: number;
  p99: number;
  worst: number;
  /** Share of frames that took over 20 ms. */
  slow: number;
}

/**
 * Records every animation frame and every phase change, from the first
 * script on. Plain JavaScript in a string: tsx compiles functions with a
 * `__name` helper that does not exist in the page.
 */
const RECORDER = `(() => {
  const w = window;
  w.__frames = [];
  w.__marks = [];
  w.__long = [];
  // The phase is read every frame: the streamed booth replaces the element the first paint had.
  const loop = (t) => {
    w.__frames.push(t);
    const booth = document.querySelector('[data-testid="booth"]');
    const phase = booth ? booth.getAttribute("data-phase") || "" : "";
    const last = w.__marks[w.__marks.length - 1];
    if (phase && (!last || last.phase !== phase)) w.__marks.push({ phase, t });
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        w.__long.push({
          start: e.startTime,
          duration: e.duration,
          blocking: e.blockingDuration || 0,
          scripts: (e.scripts || []).map((s) => ({ source: (s.sourceURL || "").split("/").pop(), fn: s.sourceFunctionName || "", duration: s.duration })),
        });
      }
    }).observe({ type: "long-animation-frame", buffered: true });
  } catch (error) {
    // Older Chromium: frame times only.
  }
})();`;

function stats(moment: string, frames: number[], from: number, to: number): WindowStats {
  const inside = frames.filter((t) => t >= from && t <= to);
  const deltas = inside.slice(1).map((t, i) => t - inside[i]).sort((a, b) => a - b);
  const at = (q: number) => (deltas.length ? deltas[Math.min(deltas.length - 1, Math.floor(q * deltas.length))] : 0);
  const seconds = (to - from) / 1000;
  return {
    moment,
    seconds,
    frames: deltas.length,
    fps: deltas.length / seconds,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    worst: deltas.at(-1) ?? 0,
    slow: deltas.length ? deltas.filter((d) => d > 20).length / deltas.length : 0,
  };
}

async function measureSize(browser: Browser, baseUrl: string, size: (typeof SIZES)[number]) {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.addInitScript(RECORDER);
  await page.goto(`${baseUrl}/`, { waitUntil: "load" });
  await page.locator('[data-testid="booth"][data-connection="open"]').waitFor();
  await page.locator('[data-testid="booth"][data-phase="pick"]').waitFor({ timeout: 120_000 });
  await page.waitForTimeout(5_000);

  const res = await fetch(`${baseUrl}/api/arena/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "pick", deviceId: `frames-${size.name}-device`, cardId: CARD }),
  });
  if (!res.ok) throw new Error(`The pick was refused: ${res.status} ${await res.text()}`);
  const phaseIs = (name: string) => page.locator(`[data-testid="booth"][data-phase="${name}"]`).waitFor({ timeout: 90_000 });
  await phaseIs("judge");
  await phaseIs("vote");
  await page.getByTestId("vote-a").click();
  await phaseIs("reveal");
  await phaseIs("gallery");
  await phaseIs("pick");
  await page.waitForTimeout(500);

  const { frames, marks, long } = await page.evaluate(() => {
    const w = window as unknown as { __frames: number[]; __marks: { phase: string; t: number }[]; __long: LongFrame[] };
    return { frames: w.__frames, marks: w.__marks, long: w.__long };
  });
  await context.close();

  const first = (phase: string) => marks.find((mark, i) => mark.phase === phase && i > 0)?.t ?? null;
  const draw = first("draw");
  const judge = first("judge");
  const reveal = first("reveal");
  const gallery = first("gallery");
  if (draw === null || judge === null || reveal === null || gallery === null) throw new Error(`Missing a phase: ${JSON.stringify(marks)}`);
  const windows = [
    stats("picker at rest", frames, draw - 4_000, draw - 100),
    stats("drawing in", frames, draw + 500, Math.min(draw + 8_500, judge)),
    stats("reveal", frames, reveal, reveal + 4_500),
    stats("gallery flight", frames, gallery, gallery + 1_500),
  ];
  const inWindows = (t: number) => [[draw - 4_000, draw], [draw + 500, judge], [reveal, reveal + 4_500], [gallery, gallery + 1_500]].some(([a, b]) => t >= a && t <= b);
  return { size: size.name, windows, long: long.filter((frame) => inWindows(frame.start)) };
}

async function main(): Promise<void> {
  if (!(await portFree())) throw new Error("Port 3210 is in use. Stop that server first.");
  const only = process.argv.includes("--sizes") ? process.argv[process.argv.indexOf("--sizes") + 1].split(",") : null;
  const sizes = SIZES.filter((size) => !only || only.includes(size.name));
  const env = { AKAMAI_API_KEY: "", DEMO_MODE: "", EVENT_NAME: "frames", DATA_DIR: "data/frames" };
  fs.rmSync(env.DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!process.argv.includes("--no-build")) {
    console.log("Building...");
    await buildNext(env);
  }
  const server = startNext("start", env);
  const browser = await chromium.launch();
  const results = [];
  try {
    await waitForHealth(server.baseUrl);
    const gpu = await (async () => {
      const page = await browser.newPage();
      const renderer = await page.evaluate(() => {
        const gl = document.createElement("canvas").getContext("webgl");
        const info = gl?.getExtension("WEBGL_debug_renderer_info");
        return gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "no WebGL";
      });
      await page.close();
      return renderer;
    })();
    console.log(`Chromium renderer: ${gpu}`);
    for (const size of sizes) {
      console.log(`Playing "${CARD}" at ${size.name}...`);
      results.push(await measureSize(browser, server.baseUrl, size));
    }
    fs.writeFileSync(path.join(OUT_DIR, "frames.json"), JSON.stringify({ gpu, results }, null, 2));
  } finally {
    await browser.close();
    await stopNext(server);
    fs.rmSync(env.DATA_DIR, { recursive: true, force: true });
  }

  for (const result of results) {
    console.log(`\n${result.size}`);
    console.log("| moment | fps | p50 ms | p95 ms | p99 ms | worst ms | frames over 20 ms |");
    console.log("| --- | --- | --- | --- | --- | --- | --- |");
    for (const w of result.windows) {
      console.log(`| ${w.moment} | ${w.fps.toFixed(0)} | ${w.p50.toFixed(1)} | ${w.p95.toFixed(1)} | ${w.p99.toFixed(1)} | ${w.worst.toFixed(0)} | ${(w.slow * 100).toFixed(1)}% |`);
    }
    const scripts = new Map<string, number>();
    for (const frame of result.long) for (const s of frame.scripts) scripts.set(`${s.fn || "(anonymous)"} in ${s.source}`, (scripts.get(`${s.fn || "(anonymous)"} in ${s.source}`) ?? 0) + s.duration);
    console.log(`Long frames (over 50 ms) in these moments: ${result.long.length}. Longest: ${Math.max(0, ...result.long.map((f) => f.duration)).toFixed(0)} ms.`);
    for (const [name, ms] of [...scripts].sort((a, b) => b[1] - a[1]).slice(0, 5)) console.log(`  ${ms.toFixed(0)} ms  ${name}`);
  }
  const under = results.flatMap((result) => result.windows.filter((w) => w.fps < 50).map((w) => `${result.size} ${w.moment}: ${w.fps.toFixed(0)} fps`));
  console.log(under.length ? `\nUnder 50 fps: ${under.join("; ")}` : "\nEvery moment held 50 fps or more.");
  if (under.length) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
