/**
 * npm run soak
 *
 * A booth day on fast forward: 300 matches through the real arena, store,
 * and renderer, on a manual clock, with the mess a real day brings. The
 * first half is live, from a fake API that sometimes fails (empty output,
 * garbage, a stream that dies halfway, a judge that errors, rate limits
 * that send the arena to recordings until the probe brings it back). Then
 * the operator switches to replay, and the second half plays recordings,
 * keeping the crowd's results as replay plays. Extra screens join and
 * leave, and votes come in from other machines. Players pick and queue. A
 * second screen comes and goes. Nothing touches the network.
 *
 * After every 25 matches it forces garbage collection and samples the heap,
 * the renderer process, timers, listeners, rate-limit entries, the snapshot,
 * and the database file. It passes when the heap after the first 50 matches
 * stays flat, nothing piles up, and no match ends on an error.
 *
 *   npm run soak                    300 matches
 *   npm run soak -- --matches 1000
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROMPT_CARDS } from "@config/prompts";
import { Arena } from "@/server/arena/arena";
import { ManualClock } from "@/server/clock";
import { loadReplays } from "@/server/replay/format";
import { databasePath, ArenaStore } from "@/server/store";
import { rasterize, rasterPid } from "@/server/svg/raster";
import type { ArenaEvent } from "@/shared/protocol";
import { wordVector } from "../tests/fake-api/fake-api";
import { apiError, fakeClient, type DrawScript } from "../tests/helpers/fake-client";

const STEP_MS = 100;

function flag(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? Number(process.argv[i + 1]) : fallback;
}

/** Small seeded generator, so a soak can be run again the same way. */
function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Real model output from the fixtures, cut into stream-sized pieces. */
function drawings(): string[][] {
  const dir = path.resolve("tests/fixtures/svg");
  return fs
    .readdirSync(dir)
    .filter((file) => file.endsWith(".txt"))
    .map((file) => fs.readFileSync(path.join(dir, file), "utf8"))
    .map((text) => text.match(/[\s\S]{1,24}/g) ?? [text]);
}

const GARBAGE = ["Sure! Here is a drawing:\n", "<svg><bogus/><script>alert(1)</script></svg>", "\nHope you like it."];

interface Sample {
  matches: number;
  heapMb: number;
  externalMb: number;
  rendererMb: number | null;
  timers: number;
  listeners: number;
  rateLimit: number;
  snapshotKb: number;
  dbMb: number;
}

function rendererRssMb(): number | null {
  const pid = rasterPid();
  if (pid === null) return null;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const kb = /VmRSS:\s+(\d+)/.exec(status)?.[1];
    return kb ? Number(kb) / 1024 : null;
  } catch {
    return null;
  }
}

function fileMb(file: string): number {
  let bytes = 0;
  for (const name of [file, `${file}-wal`]) if (fs.existsSync(name)) bytes += fs.statSync(name).size;
  return bytes / 1024 / 1024;
}

/** Least-squares slope of y over x. */
function slope(points: [number, number][]): number {
  const n = points.length;
  if (n < 2) return 0;
  const mx = points.reduce((sum, [x]) => sum + x, 0) / n;
  const my = points.reduce((sum, [, y]) => sum + y, 0) / n;
  const num = points.reduce((sum, [x, y]) => sum + (x - mx) * (y - my), 0);
  const den = points.reduce((sum, [x]) => sum + (x - mx) ** 2, 0);
  return den === 0 ? 0 : num / den;
}

async function main(): Promise<void> {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (!gc) throw new Error("Run with --expose-gc (npm run soak does).");
  const target = flag("matches", 300);
  const random = seeded(7);
  const chance = seeded(11);
  const clock = new ManualClock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pictionary-soak-"));
  const dbFile = databasePath(dir);
  const store = ArenaStore.open(dbFile);
  const pieces = drawings();

  // The fake API: mostly fine, sometimes not, and now and then a rate limit for two minutes.
  let limitedUntil = -1;
  const drawScript = (): DrawScript => {
    if (clock.now() < limitedUntil) return { error: apiError(429, "Rate limit reached for requests") };
    const roll = chance();
    if (roll < 0.03) return { empty: true };
    if (roll < 0.06) return { content: GARBAGE };
    const content = pieces[Math.floor(chance() * pieces.length)];
    if (roll < 0.1) return { content, usage: true, failAfter: { chunks: Math.max(2, Math.floor(content.length / 2)) } };
    return { content, usage: true };
  };
  const fake = fakeClient({
    draw: drawScript,
    judge: () => (chance() < 0.04 ? apiError(500, "judge unavailable") : JSON.stringify({ guess: chance() < 0.5 ? "a bird" : "a red balloon", confidence: 60 })),
    embed: (text) => (chance() < 0.01 ? new Error("embedding unavailable") : wordVector(text)),
    models: () => (clock.now() < limitedUntil ? apiError(429, "Rate limit reached for requests") : ["gpt-oss-120b"]),
  });

  // Renders are real work in the renderer's child process. The clock stands still while one runs,
  // so a 50 ms render does not let minutes of booth time pass.
  let rendering = 0;
  const trackedRasterize: typeof rasterize = async (svg, options) => {
    rendering += 1;
    try {
      return await rasterize(svg, options);
    } finally {
      rendering -= 1;
    }
  };

  const logs: string[] = [];
  const arena = new Arena({
    autoPlay: true,
    eventName: "soak",
    visionModelId: "gemma-4-26b-a4b-it",
    mode: "live",
    modeReason: null,
    client: fake.client,
    store,
    replays: loadReplays().replays,
    clock,
    random,
    rasterize: trackedRasterize,
    log: (line) => logs.push(line),
  });
  await arena.start();

  let matches = 0;
  let reveals = 0;
  let liveMatches = 0;
  let replayMatches = 0;
  let switched = false;
  let device = 0;
  const watchers: (() => void)[] = [];
  /** A vote from another machine. It does not end the vote the way the booth's own tap does. */
  const remote = { sender: { address: "192.168.1.23", trusted: false, wake: false } };
  let secondScreen: (() => void) | null = null;
  const nextDevice = () => `soak-device-${String(device++ % 5_000).padStart(5, "0")}`;

  // The booth screen: always there, so attract runs. It also drives the players and the other screens.
  arena.subscribe("booth", (event: ArenaEvent) => {
    if (event.type === "match.start") {
      if (event.source === "live") liveMatches += 1;
      else replayMatches += 1;
    }
    if (event.type === "reveal") reveals += 1;
    if (event.type !== "phase") return;
    if (event.phase === "gallery") matches += 1;
    if (event.phase === "pick" && random() < 0.55) {
      // A player walks up and picks a card.
      clock.setTimeout(() => arena.command({ type: "pick", deviceId: nextDevice(), cardId: PROMPT_CARDS[Math.floor(random() * PROMPT_CARDS.length)].id }), 2_000 + random() * 8_000);
    }
    if (event.phase === "draw") {
      // Other screens come and go between matches; the line fills now and then.
      const want = Math.floor(random() * 7);
      while (watchers.length < want) watchers.push(arena.subscribe("watch", () => undefined));
      while (watchers.length > want) watchers.pop()!();
      if (random() < 0.25) arena.command({ type: "pick", deviceId: nextDevice(), cardId: PROMPT_CARDS[Math.floor(random() * PROMPT_CARDS.length)].id });
      if (random() < 0.05) arena.command({ type: "wake", deviceId: nextDevice() });
    }
    if (event.phase === "vote" && event.matchId) {
      const matchId = event.matchId;
      watchers.forEach((_, i) =>
        clock.setTimeout(() => arena.command({ type: "vote", deviceId: `soak-voter-${i}`, matchId, side: random() < 0.5 ? "a" : "b" }, remote), 500 + i * 1_100),
      );
      // The booth's own tap, in half the matches. It ends the vote, whatever votes are in by then.
      if (random() < 0.5) clock.setTimeout(() => arena.command({ type: "vote", deviceId: nextDevice(), matchId, side: "a" }), 3_000);
    }
  });

  const samples: Sample[] = [];
  let requests = 0;
  const sample = () => {
    // The fake client keeps every request body (a judge request carries a PNG). Count them and let them go.
    requests += fake.requests.length;
    fake.requests.length = 0;
    logs.splice(0, Math.max(0, logs.length - 500));
    gc();
    gc();
    const memory = process.memoryUsage();
    samples.push({
      matches,
      heapMb: memory.heapUsed / 1024 / 1024,
      externalMb: memory.external / 1024 / 1024,
      rendererMb: rendererRssMb(),
      timers: clock.pending,
      listeners: arena.clients.screens,
      rateLimit: arena.rateLimitEntries,
      snapshotKb: JSON.stringify(arena.snapshot()).length / 1024,
      dbMb: fileMb(dbFile),
    });
  };

  const started = Date.now();
  const clockStart = clock.now();
  sample();
  let nextSample = 25;
  while (matches < target) {
    if (rendering > 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      continue;
    }
    await clock.advance(STEP_MS);
    // Every 40 matches, two minutes of rate limits.
    if (matches > 0 && matches % 40 === 0 && limitedUntil < clock.now() - 300_000) limitedUntil = clock.now() + 120_000;
    // A second screen for a few matches now and then.
    if (matches % 10 === 3 && !secondScreen) secondScreen = arena.subscribe("watch", () => undefined);
    if (matches % 10 === 6 && secondScreen) {
      secondScreen();
      secondScreen = null;
    }
    // Halfway: the operator switches to replay for the rest of the day.
    if (!switched && matches >= target / 2) {
      switched = true;
      arena.command({ type: "setMode", deviceId: "soak-operator", mode: "replay" }, { admin: true });
    }
    if (matches >= nextSample) {
      sample();
      nextSample += 25;
    }
  }
  const seconds = (Date.now() - started) / 1000;
  arena.stop();
  const plays = store.countMatches("soak");
  store.close();

  const rows = samples.map((s) =>
    [s.matches, s.heapMb.toFixed(1), s.externalMb.toFixed(1), s.rendererMb === null ? "-" : s.rendererMb.toFixed(1), s.timers, s.listeners, s.rateLimit, s.snapshotKb.toFixed(1), s.dbMb.toFixed(2)].join(" | "),
  );
  console.log(`| matches | heap MB | external MB | renderer RSS MB | timers | listeners | rate-limit entries | snapshot KB | database MB |`);
  console.log(`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`);
  for (const row of rows) console.log(`| ${row} |`);

  const settled = samples.filter((s) => s.matches >= 50);
  const base = settled[0] ?? samples[0];
  const last = samples.at(-1)!;
  const heapSlope = slope(settled.map((s) => [s.matches, s.heapMb])) * 1024;
  const renderers = settled.filter((s) => s.rendererMb !== null).map((s) => [s.matches, s.rendererMb!] as [number, number]);
  const rendererSlope = slope(renderers) * 1024;
  const errors = logs.filter((line) => line.includes("stopped on an error"));
  const fallbacks = logs.filter((line) => line.includes("Playing a recorded match instead")).length;
  const downs = logs.filter((line) => line.includes("looks down")).length;
  const backs = logs.filter((line) => line.includes("The live API answered")).length;

  const checks: [string, boolean][] = [
    [`heap after match 50: ${base.heapMb.toFixed(1)} MB, at the end ${last.heapMb.toFixed(1)} MB, trend ${heapSlope.toFixed(1)} KB per match`, last.heapMb - base.heapMb < 5 && heapSlope < 15],
    // resvg's allocator keeps freed memory, so the renderer's RSS moves with the largest recent render and
    // stands still while it idles (the replay half renders nothing). A leak would pass this bound within a day.
    [`renderer process: peak RSS ${Math.max(0, ...renderers.map(([, mb]) => mb)).toFixed(0)} MB (trend ${rendererSlope.toFixed(0)} KB per match)`, Math.max(0, ...renderers.map(([, mb]) => mb)) < 768],
    [`timers waiting: at most ${Math.max(...samples.map((s) => s.timers))}`, Math.max(...settled.map((s) => s.timers)) <= Math.max(...samples.slice(0, 2).map((s) => s.timers)) + 8],
    [`listeners: at most ${Math.max(...samples.map((s) => s.listeners))} (1 booth screen, 0 to 6 others, 1 that comes and goes)`, Math.max(...samples.map((s) => s.listeners)) <= 8],
    [`rate-limit entries: at most ${Math.max(...samples.map((s) => s.rateLimit))}`, Math.max(...samples.map((s) => s.rateLimit)) < 200],
    [`snapshot: at most ${Math.max(...samples.map((s) => s.snapshotKb)).toFixed(1)} KB`, Math.max(...samples.map((s) => s.snapshotKb)) < 64],
    [`matches that stopped on an error: ${errors.length}`, errors.length === 0],
    [`every match revealed: ${reveals} reveals for ${matches} matches`, reveals >= matches],
  ];
  console.log(
    `\n${matches} matches (match starts: ${liveMatches} live, ${replayMatches} replay; live until match ${Math.floor(target / 2)}, then replay) in ${seconds.toFixed(0)} s, ${((clock.now() - clockStart) / 3_600_000).toFixed(2)} h of booth time. ` +
      `${requests + fake.requests.length} fake API requests. ${fallbacks} fell back to a recording; the API looked down ${downs} times and came back ${backs} times.`,
  );
  console.log(`Database: ${plays} stored matches, ${last.dbMb.toFixed(2)} MB (${(((last.dbMb - samples[0].dbMb) * 1024) / Math.max(1, plays)).toFixed(0)} KB per stored match, PNGs included).`);
  for (const [line, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"} ${line}`);
  if (process.env.SOAK_LOG === "1") for (const line of logs) console.log(`  log: ${line}`);
  for (const line of errors.slice(0, 5)) console.log(`  ${line}`);
  fs.rmSync(dir, { recursive: true, force: true });
  if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
