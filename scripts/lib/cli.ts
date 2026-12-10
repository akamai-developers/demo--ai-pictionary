/**
 * Shared helpers for the scripts that call the live API: calibrate,
 * calibrate:judge, record, and smoke:live.
 */

import fs from "node:fs";
import path from "node:path";
import { getEnv } from "@/server/env";
import { createInferenceClient, type InferenceClient } from "@/server/inference/client";
import { rasterizeSync } from "@/server/svg/raster";

/**
 * Loads .env from the current folder, as Next.js does for the app. Values
 * already set in the shell win. Prints nothing about the values.
 */
export function loadDotEnv(file = ".env"): void {
  if (!fs.existsSync(file)) return;
  const before = { ...process.env };
  process.loadEnvFile(file);
  for (const [key, value] of Object.entries(before)) process.env[key] = value;
}

/** The live client, or exit with a message when there is no key. */
export function requireLiveClient(script: string): { client: InferenceClient; judgeModelId: string } {
  loadDotEnv();
  const env = getEnv();
  if (!env.apiKey) {
    console.error(`${script} needs AKAMAI_API_KEY. Put it in .env (see .env.example).`);
    process.exit(2);
  }
  console.log(`Endpoint: ${env.baseUrl}`);
  return { client: createInferenceClient({ apiKey: env.apiKey, baseUrl: env.baseUrl }), judgeModelId: env.visionModelId };
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** "6.4s", or "-" for null. */
export function seconds(ms: number | null | undefined): string {
  return ms === null || ms === undefined ? "-" : `${(ms / 1000).toFixed(1)}s`;
}

export function timestamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export interface Tile {
  /** PNG of a drawing, or null for an empty slot. */
  png: Buffer | null;
  lines: string[];
  /** Text shown in an empty slot. */
  empty?: string;
}

/**
 * A grid of drawings with captions, as one PNG. Our own trusted SVG that
 * embeds each PNG, rendered with the same rasterizer as the drawings.
 */
export function writeContactSheet(file: string, rows: Tile[][], tileSize = 320): void {
  const gap = 16;
  const caption = 22;
  const columns = Math.max(1, ...rows.map((row) => row.length));
  const lineCount = Math.max(1, ...rows.flat().map((tile) => tile.lines.length));
  const rowHeight = tileSize + lineCount * caption + 12;
  const width = gap + columns * (tileSize + gap);
  const height = gap + rows.length * (rowHeight + gap);
  const parts: string[] = [];
  rows.forEach((row, r) => {
    row.forEach((tile, c) => {
      const x = gap + c * (tileSize + gap);
      const y = gap + r * (rowHeight + gap);
      if (tile.png) {
        parts.push(`<image x="${x}" y="${y}" width="${tileSize}" height="${tileSize}" href="data:image/png;base64,${tile.png.toString("base64")}"/>`);
      } else {
        parts.push(`<rect x="${x}" y="${y}" width="${tileSize}" height="${tileSize}" fill="#2A1620"/>`);
        parts.push(`<text x="${x + tileSize / 2}" y="${y + tileSize / 2}" text-anchor="middle" font-size="24" fill="#FF6B8B">${escapeXml(tile.empty ?? "no drawing")}</text>`);
      }
      tile.lines.forEach((line, i) => {
        parts.push(`<text x="${x}" y="${y + tileSize + 18 + i * caption}" font-size="15" fill="${i === 0 ? "#E6EDF7" : "#8FA3B8"}">${escapeXml(line.slice(0, 48))}</text>`);
      });
    });
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts.join("")}</svg>`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rasterizeSync(svg, { width, background: "#070B14" }));
}

/** Runs `task` over `items` with at most `limit` running at once. Results keep input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}
