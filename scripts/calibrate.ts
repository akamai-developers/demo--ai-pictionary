/**
 * npm run calibrate
 *
 * Measures every drawing model against the live API with the same side
 * runner a match uses: the draw cap, the first-token timeout, and the early
 * stop when the SVG root closes.
 *
 *   npm run calibrate                               all draw models, 3 prompts each
 *   npm run calibrate -- --models kimi-k3,glm-5.3   some models
 *   npm run calibrate -- --prompts 6 --runs 2       more samples
 *   npm run calibrate -- --models kimi-k3 --extra '{"chat_template_kwargs":{"thinking":false}}'
 *   npm run calibrate -- --max-tokens 3000          override the budget for this run
 *   npm run calibrate -- --judge                    also ask the judge to guess each drawing
 *   npm run calibrate -- --all                      include models with enabled: false
 *
 * Writes data/calibration/<time>/results.json and contact.png (one row per
 * model). Prints a Markdown table for docs/calibration.md. Settings that
 * work go in each model's `request` field in config/models.ts.
 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { ARENA_TIMINGS, JUDGE } from "@config/arena";
import { AKAMAI_MODELS, drawModels, type AkamaiModel } from "@config/models";
import { systemClock } from "@/server/clock";
import { drawSettings, type DrawSettings } from "@/server/inference/draw";
import { drawLiveSide, judgeSides } from "@/server/inference/match";
import { DRAW_PROMPT_VERSION } from "@/server/inference/prompt";
import { rasterize } from "@/server/svg/raster";
import { blindRedactor } from "@/server/svg/redact";
import { mapLimit, median, requireLiveClient, seconds, timestamp, writeContactSheet, type Tile } from "./lib/cli";

/** Fixed prompts, so runs compare. The first three are the default set. */
const CALIBRATION_PROMPTS = [
  "A T-Rex eating ramen",
  "An octopus playing the drums",
  "A lighthouse in a thunderstorm",
  "A robot watering a cactus",
  "A fox wearing headphones",
  "A penguin surfing a huge wave",
];

interface RunRecord {
  model: string;
  prompt: string;
  run: number;
  status: "done" | "dnf";
  end: string;
  finishReason: string | null;
  error: string | null;
  ttftMs: number | null;
  firstContentMs: number | null;
  firstStrokeMs: number | null;
  totalMs: number;
  tokens: number;
  tokensPerSec: number;
  reasoningChars: number;
  contentChars: number;
  elements: number;
  shapes: number;
  droppedElements: number;
  droppedAttrs: number;
  guess?: string;
  confidence?: number;
  raw?: number;
  match?: boolean;
  png?: string;
}

const { values } = parseArgs({
  options: {
    models: { type: "string" },
    prompts: { type: "string", default: "3" },
    runs: { type: "string", default: "1" },
    concurrency: { type: "string", default: "6" },
    extra: { type: "string" },
    "max-tokens": { type: "string" },
    judge: { type: "boolean", default: false },
    all: { type: "boolean", default: false },
    label: { type: "string" },
  },
});

function pickModels(): AkamaiModel[] {
  const pool = values.all ? AKAMAI_MODELS.filter((m) => m.capabilities.includes("draw")) : drawModels();
  if (!values.models) return pool;
  const ids = values.models.split(",").map((id) => id.trim()).filter(Boolean);
  const unknown = ids.filter((id) => !AKAMAI_MODELS.some((m) => m.id === id && m.capabilities.includes("draw")));
  if (unknown.length) {
    console.error(`Not drawing models in config/models.ts: ${unknown.join(", ")}`);
    process.exit(2);
  }
  return ids.map((id) => AKAMAI_MODELS.find((m) => m.id === id)!);
}

function settingsFor(model: AkamaiModel): DrawSettings {
  const base = drawSettings(model);
  return {
    ...base,
    ...(values["max-tokens"] ? { maxTokens: Number(values["max-tokens"]) } : {}),
    ...(values.extra ? { extraBody: JSON.parse(values.extra) as Record<string, unknown> } : {}),
  };
}

async function main(): Promise<void> {
  const { client, judgeModelId } = requireLiveClient("calibrate");
  const models = pickModels();
  const prompts = CALIBRATION_PROMPTS.slice(0, Math.max(1, Math.min(CALIBRATION_PROMPTS.length, Number(values.prompts))));
  const runs = Math.max(1, Number(values.runs));
  const outDir = path.resolve("data/calibration", `${timestamp()}${values.label ? `-${values.label}` : ""}`);
  fs.mkdirSync(outDir, { recursive: true });
  const redact = blindRedactor();

  console.log(
    `Calibrating ${models.length} models x ${prompts.length} prompts x ${runs} runs. Prompt v${DRAW_PROMPT_VERSION}, cap ${ARENA_TIMINGS.drawCapMs / 1000}s.\n`,
  );

  const perModel = await mapLimit(models, Number(values.concurrency), async (model) => {
    const settings = settingsFor(model);
    const records: RunRecord[] = [];
    const tiles: Tile[] = [];
    let n = 0;
    for (let run = 1; run <= runs; run++) {
      for (const prompt of prompts) {
        n++;
        const start = systemClock.now();
        const { result } = await drawLiveSide({
          client,
          model,
          prompt,
          side: "a",
          idPrefix: `cal${n}-a`,
          clock: systemClock,
          deadline: start + ARENA_TIMINGS.drawCapMs,
          redact,
          settings,
        });
        const t = result.telemetry;
        const record: RunRecord = {
          model: model.id,
          prompt,
          run,
          status: result.status,
          end: result.end,
          finishReason: result.finishReason,
          error: result.error,
          ttftMs: t.ttftMs,
          firstContentMs: result.firstContentMs,
          firstStrokeMs: t.firstStrokeMs,
          totalMs: t.elapsedMs,
          tokens: t.tokens,
          tokensPerSec: t.tokensPerSec,
          reasoningChars: result.reasoningChars,
          contentChars: result.contentChars,
          elements: result.stats.elements,
          shapes: result.stats.shapes,
          droppedElements: result.stats.droppedElements,
          droppedAttrs: result.stats.droppedAttrs,
        };
        let png: Buffer | null = null;
        if (result.status === "done") {
          png = await rasterize(result.svg, { width: 400 });
          record.png = `${model.id}-${n}.png`;
          fs.writeFileSync(path.join(outDir, record.png), png);
          fs.writeFileSync(path.join(outDir, `${model.id}-${n}.svg`), result.svg);
          if (values.judge) {
            const judgePng = await rasterize(result.svg, { width: JUDGE.imageSize });
            const judged = await judgeSides(client, judgeModelId, prompt, { a: judgePng, b: null }, new AbortController().signal, redact);
            const judge = judged.a;
            if (judge) {
              record.guess = judge.guess;
              record.confidence = judge.confidence;
              record.raw = judge.score?.raw;
              record.match = judge.score?.match;
            }
          }
        }
        records.push(record);
        tiles.push({
          png,
          empty: result.end,
          lines: [
            `${prompt}`,
            `${seconds(t.elapsedMs)} ${t.tokens} tok ${result.stats.shapes} shapes ${result.end}`,
            ...(record.guess !== undefined ? [`${record.match ? "MATCH" : "MISS"} ${record.raw?.toFixed(3)} "${record.guess}"`] : []),
          ],
        });
        console.log(
          `${model.id.padEnd(26)} ${prompt.padEnd(32)} ${result.status.padEnd(4)} ${result.end.padEnd(11)} ` +
            `ttft ${seconds(t.ttftMs).padStart(5)} content ${seconds(result.firstContentMs).padStart(5)} ` +
            `stroke ${seconds(t.firstStrokeMs).padStart(5)} total ${seconds(t.elapsedMs).padStart(6)} ` +
            `${String(t.tokens).padStart(5)} tok ${String(t.tokensPerSec).padStart(6)} tok/s ` +
            `${String(result.stats.shapes).padStart(3)} shapes${result.reasoningChars ? ` ${result.reasoningChars} reasoning chars` : ""}` +
            `${result.error ? ` [${result.error}]` : ""}${record.guess !== undefined ? ` -> "${record.guess}" ${record.raw}` : ""}`,
        );
      }
    }
    return { model, settings, records, tiles };
  });

  const records = perModel.flatMap((m) => m.records);
  fs.writeFileSync(
    path.join(outDir, "results.json"),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        promptVersion: DRAW_PROMPT_VERSION,
        capMs: ARENA_TIMINGS.drawCapMs,
        settings: Object.fromEntries(perModel.map((m) => [m.model.id, { maxTokens: m.settings.maxTokens, extraBody: m.settings.extraBody }])),
        records,
      },
      null,
      2,
    ),
  );
  writeContactSheet(
    path.join(outDir, "contact.png"),
    perModel.map((m) => m.tiles.map((tile, i) => (i === 0 ? { ...tile, lines: [`${m.model.id}: ${tile.lines[0]}`, ...tile.lines.slice(1)] } : tile))),
    300,
  );

  console.log("\n| Model | Settings | Drawn | Median total | Max total | Median TTFT | Median first stroke | Median tokens | Median tok/s | Ends |");
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const { model, settings, records: rs } of perModel) {
    const done = rs.filter((r) => r.status === "done");
    const ends = Object.entries(rs.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.end]: (acc[r.end] ?? 0) + 1 }), {}))
      .map(([end, count]) => `${end} ${count}`)
      .join(", ");
    const extra = Object.keys(settings.extraBody).length ? JSON.stringify(settings.extraBody) : "default";
    console.log(
      `| ${model.id} | ${extra}, max ${settings.maxTokens} | ${done.length}/${rs.length} | ${seconds(median(rs.map((r) => r.totalMs)))} | ` +
        `${seconds(Math.max(...rs.map((r) => r.totalMs)))} | ${seconds(median(rs.flatMap((r) => (r.ttftMs === null ? [] : [r.ttftMs]))))} | ` +
        `${seconds(median(done.flatMap((r) => (r.firstStrokeMs === null ? [] : [r.firstStrokeMs]))))} | ${median(rs.map((r) => r.tokens)) ?? "-"} | ` +
        `${median(done.map((r) => r.tokensPerSec)) ?? "-"} | ${ends} |`,
    );
  }
  console.log(`\nWrote ${path.relative(process.cwd(), outDir)}/results.json and contact.png`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
