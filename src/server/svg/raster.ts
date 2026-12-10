/**
 * SVG to PNG with resvg, on the server. The judge, the gallery, and share
 * pages all use these PNGs, never inline model SVG.
 *
 * Fonts come from assets/fonts and nothing else, so a drawing renders the
 * same on every machine. resvg cannot read woff2 and ignores generic family
 * names, which is why the engine rewrites every `font-family` to one of the
 * two stacks in SVG_FONT and the rasterizer loads those two TTF families.
 *
 * `rasterize` renders in a child process (raster-worker.cjs), one drawing at
 * a time, with a time limit. resvg is native code: a review found small
 * drawings that segfault it or ask it for gigabytes. The engine now removes
 * every one of those it knows, and the child process means one it does not
 * know costs a drawing, not the booth. A drawing is never rendered in the
 * server process: when the child cannot start, renders fail until it can.
 * The child gets none of the server's environment, so it never holds the
 * API key, and neither does a core dump of it. The sync helpers below
 * render in this process; they are for scripts and tests.
 */

import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Resvg, type ResvgRenderOptions } from "@resvg/resvg-js";
import { RASTER } from "@config/arena";
import { COLORS } from "@config/brand";
import { SVG_FONT } from "@/shared/svg-schema";

export const FONT_DIR = path.join(process.cwd(), "assets", "fonts");

/** Default output size in pixels. Drawings are 400 x 400 user units, so this is 2x. */
export const DEFAULT_PNG_SIZE = 800;

const SANS = SVG_FONT.sans.split(",")[0].trim();
const MONO = SVG_FONT.mono.split(",")[0].trim();

let fontFiles: string[] | undefined;

/** The bundled TTF files, for resvg. */
export function bundledFonts(): string[] {
  fontFiles ??= fs
    .readdirSync(FONT_DIR)
    .filter((file) => file.endsWith(".ttf"))
    .sort()
    .map((file) => path.join(FONT_DIR, file));
  return fontFiles;
}

export interface RasterOptions {
  /** Output width in pixels. The height follows the SVG's aspect ratio. Default 800. */
  width?: number;
  /** Background color. Default: the paper color. `null` keeps it transparent. */
  background?: string | null;
}

function renderOptions(svg: string, options: RasterOptions): ResvgRenderOptions {
  // Loading the font files costs about 10 ms. Skip it when there is no text.
  const font: ResvgRenderOptions["font"] = svg.includes("<text")
    ? {
        fontFiles: bundledFonts(),
        loadSystemFonts: false,
        defaultFontFamily: SANS,
        sansSerifFamily: SANS,
        serifFamily: SANS,
        cursiveFamily: SANS,
        fantasyFamily: SANS,
        monospaceFamily: MONO,
      }
    : { loadSystemFonts: false };
  const background = options.background === undefined ? COLORS.paper : options.background;
  return {
    fitTo: { mode: "width", value: options.width ?? DEFAULT_PNG_SIZE },
    ...(background === null ? {} : { background }),
    font,
    logLevel: "off",
  };
}

function assertSvg(svg: string): void {
  if (!svg.trim()) throw new Error("Nothing to rasterize: the SVG is empty.");
}

const WORKER_FILE = path.join(/* turbopackIgnore: true */ process.cwd(), "src", "server", "svg", "raster-worker.cjs");

interface Job {
  id: number;
  svg: string;
  options: ResvgRenderOptions;
  resolve: (png: Buffer) => void;
  reject: (error: Error) => void;
}

type WorkerMessage = { ready: true } | { id: number; png: Uint8Array } | { id: number; error: string };

/** What the child needs from the environment to start: where programs and temporary files are. Nothing else is passed. */
const CHILD_ENV = ["PATH", "SystemRoot", "windir", "TEMP", "TMP", "TMPDIR"] as const;

function childEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const name of CHILD_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env as NodeJS.ProcessEnv;
}

/** After the child failed to start three times in a row, how long renders fail before it is tried again. */
const RESTART_AFTER_MS = 30_000;

/**
 * One resvg child process and a queue. A render that crashes the child or
 * runs past the time limit fails on its own; the next one gets a new child.
 * A child that cannot start fails the renders waiting for it, and is tried
 * again later. The child does not keep a script alive while it waits for
 * work.
 */
export class RasterProcess {
  private child: ChildProcess | null = null;
  private ready = false;
  private readonly queue: Job[] = [];
  private current: Job | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextId = 1;
  /** Children in a row that died before they were ready. */
  private failedStarts = 0;
  /** The child could not start. Renders fail until this time, then it is tried again. */
  private downUntil = 0;

  constructor(
    private readonly options: { timeoutMs?: number; workerFile?: string; log?: (message: string) => void; restartAfterMs?: number } = {},
  ) {}

  /** Renders with complete resvg options. Rejects when the child crashes, cannot start, or the render times out. */
  render(svg: string, options: ResvgRenderOptions): Promise<Buffer> {
    if (Date.now() < this.downUntil) return Promise.reject(new Error("The renderer is not running."));
    return new Promise<Buffer>((resolve, reject) => {
      this.queue.push({ id: this.nextId++, svg, options, resolve, reject });
      this.pump();
    });
  }

  /** Stops the child. Waiting renders fail. */
  close(): void {
    const jobs = [...(this.current ? [this.current] : []), ...this.queue.splice(0)];
    this.current = null;
    this.clearTimer();
    this.child?.kill("SIGKILL");
    this.child = null;
    this.ready = false;
    for (const job of jobs) job.reject(new Error("The rasterizer was closed."));
  }

  /** The child's process id, for tests. */
  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  private log(message: string): void {
    (this.options.log ?? ((text: string) => console.error(`[raster] ${text}`)))(message);
  }

  private pump(): void {
    if (this.current || this.queue.length === 0) return this.idle();
    const child = this.child ?? this.start();
    if (!child) return;
    // Keep the process alive while a render is waiting.
    child.channel?.ref();
    if (!this.ready) {
      // A child that never says it is ready (it could not be forked, or hangs loading resvg) must
      // not leave a render waiting forever: the judge phase waits on these.
      this.timer ??= setTimeout(() => {
        this.timer = null;
        if (child !== this.child || this.ready) return;
        this.log(`The renderer did not start in ${this.timeoutMs} ms.`);
        child.kill("SIGKILL");
        this.onExit(child, null, "SIGKILL");
      }, this.timeoutMs);
      return;
    }
    this.clearTimer();
    const job = this.queue.shift()!;
    this.current = job;
    this.timer = setTimeout(() => {
      this.log(`A render took over ${this.timeoutMs} ms. Restarting the renderer.`);
      // Let go of the child first, so its exit is not taken for the next render's.
      this.child = null;
      this.ready = false;
      child.kill("SIGKILL");
      this.fail(job, new Error(`The render took over ${this.timeoutMs} ms.`));
      this.pump();
    }, this.timeoutMs);
    child.send({ id: job.id, svg: job.svg, options: job.options });
  }

  private get timeoutMs(): number {
    return this.options.timeoutMs ?? RASTER.timeoutMs;
  }

  /** No work: let a script exit even though the child is running. */
  private idle(): void {
    if (!this.current && this.queue.length === 0) this.child?.channel?.unref();
  }

  private start(): ChildProcess | null {
    let child: ChildProcess;
    try {
      child = fork(/* turbopackIgnore: true */ this.options.workerFile ?? WORKER_FILE, [], {
        // A plain node: no tsx loader or inspector flags from the parent.
        execArgv: [],
        serialization: "advanced",
        // A crash is logged by signal; resvg's own output would only add noise.
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        // It parses hostile drawings in native code. Keep the API key and the admin token out of
        // its memory, and out of any core dump the system writes when it crashes.
        env: childEnv(),
      });
    } catch (error) {
      this.giveUp(`could not start (${error instanceof Error ? error.message : String(error)})`);
      return null;
    }
    this.child = child;
    this.ready = false;
    // The child alone never keeps this process alive; pending work does, through the channel (see pump).
    child.unref();
    child.on("message", (message: WorkerMessage) => this.onMessage(child, message));
    child.on("exit", (code, signal) => this.onExit(child, code, signal));
    // A fork that fails (no more processes allowed, no memory) emits `error` and never `exit`.
    child.on("error", () => {
      child.kill("SIGKILL");
      this.onExit(child, null, null);
    });
    return child;
  }

  private onMessage(child: ChildProcess, message: WorkerMessage): void {
    if (child !== this.child) return;
    if ("ready" in message) {
      this.ready = true;
      this.failedStarts = 0;
      return this.pump();
    }
    const job = this.current;
    if (!job || job.id !== message.id) return;
    this.clearTimer();
    this.current = null;
    if ("png" in message) job.resolve(Buffer.from(message.png.buffer, message.png.byteOffset, message.png.byteLength));
    else job.reject(new Error(message.error));
    this.pump();
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (child !== this.child) return;
    const wasReady = this.ready;
    this.child = null;
    this.ready = false;
    this.clearTimer();
    const job = this.current;
    if (job) {
      this.log(`The renderer stopped on a drawing (${signal ?? `exit ${code}`}). Starting a new one.`);
      this.fail(job, new Error(`The renderer stopped (${signal ?? `exit ${code}`}).`));
    }
    if (!wasReady && ++this.failedStarts >= 3) return this.giveUp(`stopped three times before it was ready (${signal ?? `exit ${code}`})`);
    this.pump();
  }

  private fail(job: Job, error: Error): void {
    if (this.current === job) this.current = null;
    this.clearTimer();
    job.reject(error);
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * The child cannot run right now. The renders waiting for it fail, and so
   * do new ones for a while; then it is tried again. Drawings are never
   * rendered in this process instead: one that crashes or hangs resvg would
   * take the server with it. A match goes on without the PNG (no guess from
   * the judge, nothing in the gallery).
   */
  private giveUp(why: string): void {
    const waitMs = this.options.restartAfterMs ?? RESTART_AFTER_MS;
    this.log(`The renderer process ${why}. Drawings get no PNG until it starts. Trying again in ${Math.round(waitMs / 1000)} s.`);
    this.child = null;
    this.ready = false;
    this.failedStarts = 0;
    this.downUntil = Date.now() + waitMs;
    this.clearTimer();
    for (const job of this.queue.splice(0)) job.reject(new Error("The renderer could not start."));
  }
}

const POOL_KEY = Symbol.for("ai-pictionary.raster-process");

/** The renderer child's process id, or null while none is running. For the soak's memory samples. */
export function rasterPid(): number | null {
  return (globalThis as { [POOL_KEY]?: RasterProcess })[POOL_KEY]?.pid ?? null;
}

/** The process-wide renderer, on globalThis so dev reloads share one child. */
function rasterProcess(): RasterProcess {
  const holder = globalThis as { [POOL_KEY]?: RasterProcess };
  holder[POOL_KEY] ??= new RasterProcess();
  return holder[POOL_KEY];
}

/**
 * Renders to PNG in the renderer's child process, so the event loop keeps
 * serving the booth and a drawing that breaks resvg breaks only its render.
 */
export async function rasterize(svg: string, options: RasterOptions = {}): Promise<Buffer> {
  assertSvg(svg);
  return rasterProcess().render(svg, renderOptions(svg, options));
}

/** The complete resvg options for a render, for tests that drive a RasterProcess themselves. */
export function resvgOptions(svg: string, options: RasterOptions = {}): ResvgRenderOptions {
  return renderOptions(svg, options);
}

/** Same as `rasterize`, on the calling thread. For scripts and tests. */
export function rasterizeSync(svg: string, options: RasterOptions = {}): Buffer {
  assertSvg(svg);
  return new Resvg(svg, renderOptions(svg, options)).render().asPng();
}

/** Raw RGBA pixels, for tests that check what was drawn. */
export function renderPixels(svg: string, options: RasterOptions = {}): { width: number; height: number; pixels: Buffer } {
  assertSvg(svg);
  const image = new Resvg(svg, renderOptions(svg, options)).render();
  return { width: image.width, height: image.height, pixels: image.pixels };
}
