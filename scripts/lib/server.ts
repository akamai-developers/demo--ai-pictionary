/**
 * Starting and stopping the app for the check scripts (offline, soak, frames).
 * Each script runs its own server on port 3210 with its own data folder and
 * build folder (.next-check), and stops it when done.
 */

import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

export const CHECK_PORT = 3210;
export const CHECK_DIST_DIR = ".next-check";

/** Next's own binary, not `npx next`: npx can ask the npm registry for updates, which is not the app talking. */
const NEXT_BIN = path.resolve("node_modules", ".bin", "next");

export interface NextServer {
  child: ChildProcess;
  baseUrl: string;
  /** Everything the server printed, for the report. */
  output: string[];
}

/** `next build` into the check folder. Rejects when the build fails. */
export function buildNext(env: Record<string, string | undefined> = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(NEXT_BIN, ["build"], {
      env: { ...process.env, NEXT_DIST_DIR: CHECK_DIST_DIR, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output: string[] = [];
    child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`next build failed (exit ${code}):\n${output.join("").slice(-3000)}`))));
  });
}

/**
 * `next start` (or `next dev`) on the check port, in its own process group so all its workers stop with it.
 *
 * It listens on this machine only (`-H 127.0.0.1`): Next's default is every
 * interface, and a check server has no reason to be on the network. It gets
 * no admin token from .env either, so a script's own commands are judged as
 * what they are, requests from this machine.
 */
export function startNext(mode: "start" | "dev", env: Record<string, string | undefined>, port = CHECK_PORT): NextServer {
  const child = spawn(NEXT_BIN, [mode, "-p", String(port), "-H", "127.0.0.1"], {
    // An empty value counts as set, so nothing here is read from .env unless the caller passes it: not the key either.
    env: { ...process.env, PORT: String(port), NEXT_DIST_DIR: CHECK_DIST_DIR, AKAMAI_API_KEY: "", ADMIN_TOKEN: "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const output: string[] = [];
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  return { child, baseUrl: `http://localhost:${port}`, output };
}

export async function stopNext(server: NextServer): Promise<void> {
  const { child } = server;
  if (child.pid === undefined || child.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  if (child.exitCode === null) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

export async function waitForHealth(baseUrl: string, timeoutMs = 120_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return (await res.json()) as Record<string, unknown>;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`The server at ${baseUrl} did not answer /api/health in ${timeoutMs / 1000} s.`);
}

/** True when nothing listens on the port, so a check can start its own server. */
export async function portFree(port = CHECK_PORT): Promise<boolean> {
  try {
    await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(1_000) });
    return false;
  } catch {
    return true;
  }
}
