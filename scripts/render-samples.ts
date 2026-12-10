/**
 * npm run render:samples
 *
 * Streams each sample in tests/fixtures/svg through the SVG engine in small
 * pieces, the way model output arrives, then rasterizes the clean SVG.
 * Writes screenshots/samples/<name>.svg and <name>.png, plus contact.png
 * with every sample side by side. Prints what the engine kept and dropped.
 *
 * No network. Use it to look at engine and rasterizer output.
 */

import fs from "node:fs";
import path from "node:path";
import { SvgStream } from "@/server/svg/engine";
import { rasterize, rasterizeSync } from "@/server/svg/raster";
import { blindRedactor } from "@/server/svg/redact";

const FIXTURES = path.resolve("tests/fixtures/svg");
const OUT = path.resolve("screenshots/samples");
const TILE = 400;
const GAP = 24;
const LABEL = 40;

/** Same pieces on every run: a small seeded generator. */
function pieces(text: string, seed: number): string[] {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state / 2 ** 31;
  };
  const out: string[] = [];
  for (let i = 0; i < text.length; ) {
    const size = 1 + Math.floor(next() * 24);
    out.push(text.slice(i, i + size));
    i += size;
  }
  return out;
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT, { recursive: true });
  const files = fs.readdirSync(FIXTURES).filter((file) => file.endsWith(".txt")).sort();
  const redact = blindRedactor();
  const tiles: Array<{ name: string; png: Buffer }> = [];

  for (const [index, file] of files.entries()) {
    const name = path.basename(file, ".txt");
    const raw = fs.readFileSync(path.join(FIXTURES, file), "utf8");
    const stream = new SvgStream({ idPrefix: `sample${index}-a`, redact });
    for (const piece of pieces(raw, index + 1)) stream.push(piece);
    stream.finish();

    const svg = stream.toSvg();
    if (!stream.hasDrawing) {
      console.log(`${name}: no drawing`);
      continue;
    }
    const started = performance.now();
    const png = await rasterize(svg);
    const ms = performance.now() - started;
    fs.writeFileSync(path.join(OUT, `${name}.svg`), svg);
    fs.writeFileSync(path.join(OUT, `${name}.png`), png);
    tiles.push({ name, png });

    const { chars, elements, shapes, droppedElements, droppedAttrs, limit } = stream.stats;
    console.log(
      `${name.padEnd(22)} ${String(chars).padStart(5)} chars in, ${String(svg.length).padStart(5)} out, ` +
        `${elements} elements (${shapes} shapes), dropped ${droppedElements} elements and ${droppedAttrs} attributes` +
        `${limit ? `, stopped at the ${limit} cap` : ""}, PNG ${(png.length / 1024).toFixed(0)} KB in ${ms.toFixed(0)} ms`,
    );
  }

  // Contact sheet: our own trusted SVG that embeds each PNG.
  const width = tiles.length * TILE + (tiles.length + 1) * GAP;
  const height = TILE + LABEL + 2 * GAP;
  const body = tiles
    .map(({ name, png }, i) => {
      const x = GAP + i * (TILE + GAP);
      return (
        `<image x="${x}" y="${GAP}" width="${TILE}" height="${TILE}" href="data:image/png;base64,${png.toString("base64")}"/>` +
        `<text x="${x + TILE / 2}" y="${GAP + TILE + 30}" text-anchor="middle" font-size="20" fill="#E6EDF7">${name}</text>`
      );
    })
    .join("");
  const sheet = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`;
  fs.writeFileSync(path.join(OUT, "contact.png"), rasterizeSync(sheet, { width, background: "#070B14" }));
  console.log(`\nWrote ${tiles.length} samples and contact.png to ${path.relative(process.cwd(), OUT)}/`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
