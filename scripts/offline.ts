/**
 * npm run offline
 *
 * The booth with the network cable pulled. Builds the app, then serves it
 * with `next start` while every outbound connection is blocked: the server
 * and every process it starts load scripts/lib/no-network.cjs, and Chromium
 * resolves no name but localhost. Then it plays a whole match on the booth
 * screen and checks that nothing failed and nothing tried to reach out.
 *
 * Two runs:
 *   1. Replay mode, no key. Nothing may touch the network, not even once.
 *   2. Live mode with a key, as at a booth whose internet just dropped. The server
 *      may try the inference API and nothing else; it finds it unreachable
 *      and plays recorded matches. The screen must not show it.
 *
 *   npm run offline                 build (offline too), then both runs
 *   npm run offline -- --no-build   reuse the last build in .next-check
 *
 * Port 3210 must be free. Exit 0 when both runs are clean, 1 otherwise.
 * Blocked attempts are listed in test-results/offline/. OFFLINE_TRACE=1
 * adds where each one came from.
 */

import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { DEFAULT_BASE_URL } from "@/server/env";
import { buildNext, CHECK_DIST_DIR, portFree, startNext, stopNext, waitForHealth } from "./lib/server";

const PRELOAD = path.resolve("scripts/lib/no-network.cjs");
const LOG_DIR = path.resolve("test-results/offline");
const API_HOST = new URL(DEFAULT_BASE_URL).hostname;

interface Seen {
  failed: string[];
  errors: string[];
  outside: string[];
}

/** Collects what a page does wrong: failed requests, error responses, console errors and CSP violations, requests to other origins. */
function watch(page: Page, origin: string, seen: Seen): void {
  page.on("requestfailed", (req) => {
    // The event stream is cut when the page closes or navigates. That is not a failure.
    if (req.url().includes("/api/arena/events") && req.failure()?.errorText === "net::ERR_ABORTED") return;
    seen.failed.push(`${req.url()} ${req.failure()?.errorText ?? ""}`);
  });
  page.on("response", (res) => {
    if (res.status() >= 400) seen.failed.push(`${res.status()} ${res.url()}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") seen.errors.push(msg.text().slice(0, 300));
  });
  page.on("pageerror", (error) => seen.errors.push(error.message));
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (["http:", "https:", "ws:", "wss:"].includes(url.protocol) && url.origin !== origin) seen.outside.push(req.url());
  });
  void page.addInitScript(() =>
    document.addEventListener("securitypolicyviolation", (event) => console.error(`CSP violation: ${event.violatedDirective} ${event.blockedURI}`)),
  );
}

async function phase(page: Page, name: string | RegExp, timeout = 60_000): Promise<void> {
  await page.getByTestId("booth").waitFor({ timeout });
  const deadline = Date.now() + timeout;
  for (;;) {
    const current = (await page.getByTestId("booth").getAttribute("data-phase")) ?? "";
    if (typeof name === "string" ? current === name : name.test(current)) return;
    if (Date.now() > deadline) throw new Error(`The booth did not reach ${name} (it shows ${current}).`);
    await page.waitForTimeout(200);
  }
}

/** Plays one match from the booth screen: tap a card, vote, and wait for the next pick. */
async function playMatch(browser: Browser, baseUrl: string, seen: Seen): Promise<string> {
  const origin = new URL(baseUrl).origin;
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const booth = await context.newPage();
  watch(booth, origin, seen);
  await booth.goto(`${baseUrl}/`, { waitUntil: "load" });
  await booth.locator('[data-testid="booth"][data-connection="open"]').waitFor({ timeout: 30_000 });
  await booth.locator('[data-testid="status-dot"][data-mode="replay"]').waitFor({ timeout: 15_000 });
  await phase(booth, "pick");
  const card = booth.getByTestId("prompt-card").first();
  const prompt = ((await card.locator("span").last().textContent()) ?? "").trim();
  await card.click();
  await booth.getByTestId("play-match").click();
  await phase(booth, "draw", 10_000);
  await phase(booth, /judge|vote|reveal/, 60_000);
  await phase(booth, /vote|reveal/, 30_000);
  if ((await booth.getByTestId("booth").getAttribute("data-phase")) === "vote") await booth.getByTestId("vote-a").click();
  await phase(booth, "reveal", 15_000);
  await phase(booth, "gallery", 15_000);
  await phase(booth, "pick", 15_000);
  // The winner is in the film strip now. Its PNG comes from this server, like every image on the page.
  await booth.waitForTimeout(1_000);
  // An image with no src is the flying copy of a winner, waiting for the next flight.
  const broken = await booth.evaluate(() =>
    Array.from(document.images)
      .filter((img) => img.getAttribute("src") && (!img.complete || img.naturalWidth === 0))
      .map((img) => img.src),
  );
  for (const src of broken) seen.failed.push(`image did not load: ${src}`);
  await context.close();
  return prompt;
}

interface RunResult {
  name: string;
  ok: boolean;
  lines: string[];
}

async function run(browser: Browser, name: string, env: Record<string, string>, allowedOutbound: (line: string) => boolean): Promise<RunResult> {
  const log = path.join(LOG_DIR, `${name}.log`);
  fs.rmSync(log, { force: true });
  const dataDir = `data/offline-${name}`;
  fs.rmSync(dataDir, { recursive: true, force: true });
  // OFFLINE_NO_PRELOAD=1: inside a real network cut (`sudo unshare --net`), let the OS do the blocking.
  const preload = process.env.OFFLINE_NO_PRELOAD === "1" ? {} : { NODE_OPTIONS: `--require ${PRELOAD}`, OFFLINE_LOG: log };
  const server = startNext("start", { ...env, DATA_DIR: dataDir, ...preload });
  const seen: Seen = { failed: [], errors: [], outside: [] };
  const lines: string[] = [];
  let prompt = "";
  let ok = true;
  try {
    await waitForHealth(server.baseUrl, 60_000);
    prompt = await playMatch(browser, server.baseUrl, seen);
    const health = (await (await fetch(`${server.baseUrl}/api/health`)).json()) as { mode: string };
    lines.push(`the booth showed replay mode from the first paint; health says ${health.mode}`);
    lines.push(`played "${prompt}" from tap to the next pick`);
  } catch (error) {
    ok = false;
    lines.push(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await stopNext(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  const attempts = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  const unexpected = attempts.filter((line) => !allowedOutbound(line));
  const expected = attempts.length - unexpected.length;
  lines.push(`server tried to reach out ${attempts.length} times${expected > 0 ? ` (${expected} to ${API_HOST}, as expected)` : ""}`);
  for (const line of unexpected) lines.push(`  unexpected: ${line}`);
  for (const [label, list] of [
    ["failed requests", seen.failed],
    ["console errors", seen.errors],
    ["requests to other origins", seen.outside],
  ] as const) {
    lines.push(`${label}: ${list.length}`);
    for (const item of list.slice(0, 10)) lines.push(`  ${item}`);
  }
  const serverErrors = server.output.join("").split("\n").filter((line) => /\b(error|unhandled|exception)\b/i.test(line) && !/\[arena\]/.test(line));
  lines.push(`server error lines: ${serverErrors.length}`);
  for (const line of serverErrors.slice(0, 10)) lines.push(`  ${line}`);
  ok = ok && unexpected.length === 0 && seen.failed.length === 0 && seen.errors.length === 0 && seen.outside.length === 0 && serverErrors.length === 0;
  return { name, ok, lines };
}

async function main(): Promise<void> {
  if (!(await portFree())) throw new Error("Port 3210 is in use. Stop that server first.");
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const noKey = { AKAMAI_API_KEY: "", DEMO_MODE: "", EVENT_NAME: "offline" };
  if (!process.argv.includes("--no-build")) {
    fs.rmSync(CHECK_DIST_DIR, { recursive: true, force: true });
    const buildLog = path.join(LOG_DIR, "build.log");
    fs.rmSync(buildLog, { force: true });
    console.log("Building with the network blocked...");
    await buildNext({ ...noKey, NODE_OPTIONS: `--require ${PRELOAD}`, OFFLINE_LOG: buildLog });
    const tries = fs.existsSync(buildLog) ? fs.readFileSync(buildLog, "utf8").split("\n").filter(Boolean) : [];
    console.log(`Build done. It tried to reach out ${tries.length} times.${tries.length ? `\n  ${tries.join("\n  ")}` : ""}`);
    if (tries.length > 0) process.exitCode = 1;
  }

  const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost"] });
  const results: RunResult[] = [];
  try {
    results.push(await run(browser, "replay-no-key", noKey, () => false));
    results.push(
      await run(browser, "live-wifi-down", { AKAMAI_API_KEY: "offline-check-key", AKAMAI_BASE_URL: DEFAULT_BASE_URL, DEMO_MODE: "live", EVENT_NAME: "offline" }, (line) =>
        line.endsWith(`dns ${API_HOST}`),
      ),
    );
  } finally {
    await browser.close();
  }
  for (const result of results) {
    console.log(`\n${result.ok ? "PASS" : "FAIL"} ${result.name}`);
    for (const line of result.lines) console.log(`  ${line}`);
  }
  if (results.some((result) => !result.ok)) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
