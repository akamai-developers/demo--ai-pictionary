/**
 * npm run soak:browser
 *
 * The booth screen in Chromium, for 15 minutes of real time, on a
 * production build in replay mode. Attract mode plays matches on its own;
 * every third match a player picks a prompt on the screen, and every match
 * gets a tap on a drawing in its vote.
 *
 * Each time the booth comes back to the picker, it waits for the picker to
 * settle, forces garbage collection in the page and in the server (over
 * the Node inspector, on a random local port), and samples the JS heap, DOM
 * nodes, and event listeners, plus the server's heap and RSS. Sampling at
 * the same moment of every match makes the samples comparable. It passes
 * when nothing climbs over the second half of the run and the page logs no
 * error and fails no request.
 *
 *   npm run soak:browser                  15 minutes
 *   npm run soak:browser -- --minutes 60
 *   npm run soak:browser -- --no-build    reuse the last build in .next-check
 *
 * Port 3210 must be free.
 */

import fs from "node:fs";
import { chromium, type CDPSession, type Page } from "@playwright/test";
import { buildNext, portFree, startNext, stopNext, waitForHealth } from "./lib/server";

const MB = 1024 * 1024;
const WARMUP_MS = 3 * 60_000;

function flag(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? Number(process.argv[i + 1]) : fallback;
}

interface PageSample {
  heapMb: number;
  nodes: number;
  listeners: number;
}

interface Sample {
  minute: number;
  match: number;
  booth: PageSample;
  serverRssMb: number;
  serverHeapMb: number;
}

async function measure(cdp: CDPSession): Promise<PageSample> {
  await cdp.send("HeapProfiler.collectGarbage");
  const { metrics } = await cdp.send("Performance.getMetrics");
  const get = (name: string) => metrics.find((metric) => metric.name === name)?.value ?? 0;
  return { heapMb: get("JSHeapUsedSize") / MB, nodes: get("Nodes"), listeners: get("JSEventListeners") };
}

/** The server's JS heap after a forced garbage collection, through its inspector. */
async function serverHeapMb(inspector: string): Promise<number> {
  const ws = new WebSocket(inspector);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let next = 0;
  const call = (method: string) =>
    new Promise<{ usedSize?: number }>((resolve) => {
      const id = ++next;
      const onMessage = (event: MessageEvent) => {
        const message = JSON.parse(String(event.data)) as { id?: number; result?: { usedSize?: number } };
        if (message.id !== id) return;
        ws.removeEventListener("message", onMessage);
        resolve(message.result ?? {});
      };
      ws.addEventListener("message", onMessage);
      ws.send(JSON.stringify({ id, method }));
    });
  await call("HeapProfiler.collectGarbage");
  const usage = await call("Runtime.getHeapUsage");
  ws.close();
  return (usage.usedSize ?? 0) / MB;
}

function slope(points: [number, number][]): number {
  const n = points.length;
  if (n < 2) return 0;
  const mx = points.reduce((sum, [x]) => sum + x, 0) / n;
  const my = points.reduce((sum, [, y]) => sum + y, 0) / n;
  const den = points.reduce((sum, [x]) => sum + (x - mx) ** 2, 0);
  return den === 0 ? 0 : points.reduce((sum, [x, y]) => sum + (x - mx) * (y - my), 0) / den;
}

function watchErrors(page: Page, problems: string[]): void {
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console: ${msg.text().slice(0, 200)}`);
  });
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  page.on("requestfailed", (req) => {
    if (req.url().includes("/api/arena/events") && req.failure()?.errorText === "net::ERR_ABORTED") return;
    problems.push(`failed: ${req.url()} ${req.failure()?.errorText ?? ""}`);
  });
  page.on("response", (res) => {
    if (res.status() >= 400) problems.push(`${res.status()} ${res.url()}`);
  });
}

async function main(): Promise<void> {
  if (!(await portFree())) throw new Error("Port 3210 is in use. Stop that server first.");
  const minutes = flag("minutes", 15);
  const env = { AKAMAI_API_KEY: "", DEMO_MODE: "", BOOTH_AUTOPLAY: "1", EVENT_NAME: "soak", DATA_DIR: "data/soak-browser" };
  fs.rmSync(env.DATA_DIR, { recursive: true, force: true });
  if (!process.argv.includes("--no-build")) {
    console.log("Building...");
    await buildNext(env);
  }
  // A random inspector port, so the soak can force a garbage collection in the server before each sample.
  const server = startNext("start", { ...env, NODE_OPTIONS: "--inspect=127.0.0.1:0" });
  const browser = await chromium.launch();
  const problems: string[] = [];
  const samples: Sample[] = [];
  try {
    await waitForHealth(server.baseUrl);
    const inspector = /Debugger listening on (ws:\/\/\S+)/.exec(server.output.join(""))?.[1];
    if (!inspector) throw new Error("The server's inspector address did not show up in its output.");
    const boothContext = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    const booth = await boothContext.newPage();
    watchErrors(booth, problems);
    await booth.goto(`${server.baseUrl}/`, { waitUntil: "load" });
    await booth.locator('[data-testid="booth"][data-connection="open"]').waitFor();
    const boothCdp = await boothContext.newCDPSession(booth);
    await boothCdp.send("Performance.enable");

    const started = Date.now();
    const endAt = started + minutes * 60_000;
    let matches = 0;
    let last = "";
    let voted = "";
    console.log(`Soaking for ${minutes} minutes: the booth plays matches on its own, a player picks every third one.`);
    while (Date.now() < endAt || last !== "pick") {
      const phase = (await booth.getByTestId("booth").getAttribute("data-phase")) ?? "";
      const match = (await booth.getByTestId("booth").getAttribute("data-match")) ?? "";
      if (phase === "pick" && last && last !== "pick") {
        matches += 1;
        await booth.waitForTimeout(2_500);
        const boothSample = await measure(boothCdp);
        const serverHeap = await serverHeapMb(inspector);
        const health = (await (await fetch(`${server.baseUrl}/api/health`)).json()) as { memory: { rssMb: number } };
        const sample: Sample = {
          minute: (Date.now() - started) / 60_000,
          match: matches,
          booth: boothSample,
          serverRssMb: health.memory.rssMb,
          serverHeapMb: serverHeap,
        };
        samples.push(sample);
        console.log(
          `  ${sample.minute.toFixed(1)} min, match ${matches}: booth ${boothSample.heapMb.toFixed(1)} MB, ${boothSample.nodes} nodes, ${boothSample.listeners} listeners; server heap ${serverHeap.toFixed(1)} MB, RSS ${health.memory.rssMb} MB`,
        );
        // A player at the booth, every third match.
        if (matches % 3 === 0 && Date.now() < endAt) {
          const card = booth.getByTestId("prompt-card").first();
          if (await card.isVisible()) {
            await card.click();
            await booth.getByTestId("play-match").click();
          }
        }
      }
      if (phase === "vote" && match !== voted && (await booth.getByTestId("vote-a").isVisible().catch(() => false))) {
        voted = match;
        await booth.getByTestId(matches % 2 ? "vote-a" : "vote-b").click();
      }
      last = phase;
      if (Date.now() > endAt + 180_000) throw new Error("The booth did not come back to the picker within 3 minutes of the end.");
      await booth.waitForTimeout(250);
    }
  } finally {
    await browser.close();
    await stopNext(server);
    fs.rmSync(env.DATA_DIR, { recursive: true, force: true });
  }

  const end = samples.at(-1);
  if (!end) throw new Error("No samples: the booth never finished a match.");
  // Trends come from the second half of the run (and never the first three minutes): caches and
  // compiled code fill up over the first 30 or so matches, then level off.
  const from = Math.max(WARMUP_MS / 60_000, end.minute / 2);
  const settled = samples.filter((sample) => sample.minute >= from);
  const base = settled[0] ?? samples[0];
  const trend = (pick: (s: Sample) => number) => slope(settled.map((s) => [s.minute, pick(s)]));
  const checks: [string, boolean][] = [
    [`booth heap: ${base.booth.heapMb.toFixed(1)} MB after warm-up, ${end.booth.heapMb.toFixed(1)} MB at the end, trend ${(trend((s) => s.booth.heapMb) * 1024).toFixed(0)} KB per minute`, trend((s) => s.booth.heapMb) < 0.1 && end.booth.heapMb - base.booth.heapMb < 3],
    [`booth DOM nodes: ${base.booth.nodes} to ${end.booth.nodes}, trend ${trend((s) => s.booth.nodes).toFixed(1)} per minute`, trend((s) => s.booth.nodes) < 5],
    [`booth listeners: ${base.booth.listeners} to ${end.booth.listeners}, trend ${trend((s) => s.booth.listeners).toFixed(1)} per minute`, trend((s) => s.booth.listeners) < 2],
    [`server heap after GC: ${base.serverHeapMb.toFixed(1)} MB to ${end.serverHeapMb.toFixed(1)} MB, trend ${(trend((s) => s.serverHeapMb) * 1024).toFixed(0)} KB per minute`, trend((s) => s.serverHeapMb) < 0.1],
    [`errors and failed requests: ${problems.length}`, problems.length === 0],
  ];
  console.log(`\n${samples.length} matches in ${end.minute.toFixed(1)} minutes; trends from minute ${from.toFixed(1)} on. Server RSS ${base.serverRssMb} MB there, ${end.serverRssMb} MB at the end.`);
  for (const [line, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"} ${line}`);
  for (const problem of problems.slice(0, 10)) console.log(`  ${problem}`);
  if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
