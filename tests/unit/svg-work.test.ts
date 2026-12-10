/**
 * Bounded work. These drawings pass every size cap, yet before this check
 * they crashed resvg (reference cycles), asked it for 40 GB (a pattern
 * tile), or took seconds in resvg and the browser (nesting, dashes). Each
 * must now come out of the engine cheap to render, and the renderer's child
 * process must contain whatever still breaks resvg.
 *
 * Renders go through a RasterProcess, a child process, so a regression
 * fails a test instead of crashing the test runner.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SVG_LIMITS } from "@config/arena";
import { sanitizeSvg } from "@/server/svg/engine";
import { dashPeriod, dashesPerPeriod, outlineLength, pathLength, pathOutline, pointsOutline } from "@/server/svg/outline";
import { CANVAS_AREA, canvases, shapeSize, strokeArea } from "@/server/svg/paint";
import { RasterProcess, rasterizeSync, renderPixels, resvgOptions } from "@/server/svg/raster";
import type { SvgOp } from "@/shared/protocol";
import {
  CLIP_USE_CYCLE,
  HUGE_PATTERN,
  MASK_PATTERN_CYCLE,
  PATTERN_HREF_CYCLE,
  dashedZigzag,
  nested,
  referenceCycle,
  wrapDrawing,
} from "../helpers/hostile";
import { fixtures } from "../helpers/svg";

const renderer = new RasterProcess({ timeoutMs: 4_000, log: () => undefined });
afterAll(() => renderer.close());

const PNG = "89504e470d0a1a0a";
const clean = (raw: string) => sanitizeSvg(raw, { idPrefix: "w1-a" });

async function render(svg: string, width = 800): Promise<{ png: Buffer; ms: number }> {
  const started = performance.now();
  const png = await renderer.render(svg, resvgOptions(svg, { width }));
  return { png, ms: performance.now() - started };
}

/** Every `url(#x)` and `href="#x"` points at an element that closed before the reference. */
function assertBackwardRefs(ops: readonly SvgOp[]): void {
  const idOf = new Map<number, string>();
  const closed = new Set<string>();
  for (const op of ops) {
    if (op.kind === "open") {
      for (const [name, value] of Object.entries(op.attrs)) {
        const targets = name === "href" ? [value.slice(1)] : [...value.matchAll(/url\(#([^)]+)\)/g)].map((match) => match[1]);
        for (const target of targets) expect(closed.has(target), `${op.tag} ${name}="${value}" points forward`).toBe(true);
      }
      if (op.attrs.id) idOf.set(op.node, op.attrs.id);
    } else if (op.kind === "close" && idOf.has(op.node)) closed.add(idOf.get(op.node)!);
  }
}

/** Nothing inside a clipPath clips. */
function assertNoNestedClips(ops: readonly SvgOp[]): void {
  const inClip = new Map<number, boolean>();
  for (const op of ops) {
    if (op.kind !== "open") continue;
    const inside = (op.parent !== null && inClip.get(op.parent)) || false;
    if (inside || op.tag === "clipPath") expect(op.attrs["clip-path"], `${op.tag} clips inside a clipPath`).toBeUndefined();
    inClip.set(op.node, inside || op.tag === "clipPath");
  }
}

const tags = (ops: readonly SvgOp[]) => ops.flatMap((op) => (op.kind === "open" ? [op.tag] : []));

describe("references cannot form a cycle", () => {
  it.each([
    ["three clipPaths", referenceCycle("clipPath")],
    ["four clipPaths", referenceCycle("clipPath", 4)],
    ["three masks", referenceCycle("mask")],
    ["three patterns", referenceCycle("pattern")],
    ["a mask and a pattern", MASK_PATTERN_CYCLE],
    ["a pattern that inherits from itself", PATTERN_HREF_CYCLE],
    ["a clip that draws its own shape", CLIP_USE_CYCLE],
  ])("%s: every reference points back, and it renders", async (_name, raw) => {
    const out = clean(raw);
    expect(out.hasDrawing).toBe(true);
    expect(out.svg).toContain('fill="#123456"');
    assertBackwardRefs(out.ops);
    const { png } = await render(out.svg);
    expect(png.subarray(0, 8).toString("hex")).toBe(PNG);
  });

  it("keeps a reference back to a gradient or a clipPath that has closed", () => {
    const out = clean(
      wrapDrawing(
        '<defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient><clipPath id="c"><circle r="50"/></clipPath></defs><rect width="100" height="100" fill="url(#g)" clip-path="url(#c)"/>',
      ),
    );
    const rect = out.ops.filter((op) => op.kind === "open" && op.tag === "rect").at(-1);
    expect(rect?.kind === "open" && rect.attrs).toMatchObject({ fill: "url(#w1-a-0)", "clip-path": "url(#w1-a-1)" });
  });

  it("paints nothing for a reference to the wrong kind of element, or to the other side's ids", () => {
    const out = clean(wrapDrawing('<g id="g1"><circle r="5"/></g><rect width="9" height="9" fill="url(#g1)" stroke="url(#w1-b-0) red" clip-path="url(#g1)"/>'));
    const rect = out.ops.filter((op) => op.kind === "open" && op.tag === "rect").at(-1);
    expect(rect?.kind === "open" && rect.attrs).toMatchObject({ fill: "none", stroke: "red" });
    expect(rect?.kind === "open" && rect.attrs["clip-path"]).toBeUndefined();
  });
});

describe("no mask and no pattern", () => {
  it("drops both, and a fill that pointed at one paints nothing", () => {
    for (const raw of [HUGE_PATTERN, referenceCycle("mask"), nested("pattern", 3)]) {
      const out = clean(raw);
      expect(tags(out.ops)).not.toContain("pattern");
      expect(tags(out.ops)).not.toContain("mask");
      expect(out.svg).not.toMatch(/<pattern|<mask|\smask=/);
    }
    expect(clean(HUGE_PATTERN).svg).toContain('<rect width="400" height="400" fill="none"/>');
  });
});

describe("nesting cannot multiply the work", () => {
  it.each([
    ["clipPaths, 14 levels", nested("clipPath", 14)],
    ["masks, 12 levels", nested("mask", 12)],
    ["patterns, 16 levels", nested("pattern", 16)],
  ])("%s: nothing clips inside a clip, and it renders in well under a second", async (_name, raw) => {
    const out = clean(raw);
    assertNoNestedClips(out.ops);
    const { ms } = await render(out.svg);
    expect(ms).toBeLessThan(1_000);
  });

  it(`applies at most ${SVG_LIMITS.maxClipRefs} clips, <use> copies counted`, () => {
    const clipped = Array.from({ length: 40 }, (_, i) => `<rect x="${i}" width="5" height="5" clip-path="url(#c)"/>`).join("");
    const out = clean(wrapDrawing(`<clipPath id="c"><circle r="99"/></clipPath>${clipped}`));
    const clips = out.ops.filter((op) => op.kind === "open" && op.attrs["clip-path"]).length;
    expect(clips).toBe(SVG_LIMITS.maxClipRefs);

    // A group with 20 clips, then copies of it: the copies past the cap are dropped.
    const group = `<g id="g">${Array.from({ length: 20 }, (_, i) => `<rect x="${i}" width="5" height="5" clip-path="url(#c)"/>`).join("")}</g>`;
    const copies = clean(wrapDrawing(`<clipPath id="c"><circle r="99"/></clipPath>${group}<use href="#g"/><use href="#g"/>`));
    expect(tags(copies.ops).filter((tag) => tag === "use")).toHaveLength(0);
  });
});

describe("dashes are counted", () => {
  it("drops a dash pattern that would make too many dashes, so the stroke is solid and fast", async () => {
    const out = clean(dashedZigzag(1_600, "0.5", 10));
    expect(out.svg).not.toContain("stroke-dasharray");
    // The path is cut to the path cap, and as many copies kept as the path data budget allows.
    expect(tags(out.ops).filter((tag) => tag === "use").length).toBeGreaterThan(3);
    const { ms } = await render(out.svg);
    expect(ms).toBeLessThan(1_000);
  });

  it("keeps the dash patterns recorded drawings use", () => {
    const out = clean(
      wrapDrawing(
        '<path d="M85,-5 Q95,-5 110,10 Q120,25 120,45" stroke="#c80" fill="none" stroke-dasharray="8,4"/><circle cx="200" cy="120" r="60" fill="none" stroke="#36e" stroke-width="15" stroke-dasharray="20, 10"/><path d="M215 330 Q280 352 345 330" stroke="#fff" stroke-dasharray="6 6"/>',
      ),
    );
    expect(out.svg.match(/stroke-dasharray/g)).toHaveLength(3);
  });

  it(`counts copies: past ${SVG_LIMITS.maxDashes} dashes in the drawing, copies of a dashed shape are dropped`, () => {
    // Four segments of 566 units at 5 + 5: 227 dashes each, under the limit for one shape.
    const out = clean(dashedZigzag(4, "5 5", 14));
    expect(out.svg).toContain("stroke-dasharray");
    const uses = tags(out.ops).filter((tag) => tag === "use").length;
    // The shape itself and three copies fit in the drawing's budget. The next ones do not.
    expect(uses).toBe(Math.floor(SVG_LIMITS.maxDashes / 227) - 1);
  });

  it(`caps path data drawn at ${SVG_LIMITS.maxPathData} characters, <use> copies counted`, async () => {
    const out = clean(dashedZigzag(1_600, "none", 63));
    const uses = tags(out.ops).filter((tag) => tag === "use").length;
    const path = out.ops.find((op) => op.kind === "open" && op.tag === "path");
    const length = path?.kind === "open" ? path.attrs.d.length : 0;
    expect(length).toBeGreaterThan(SVG_LIMITS.maxPathChars - 100);
    expect((uses + 1) * length).toBeLessThanOrEqual(SVG_LIMITS.maxPathData);
    expect(uses).toBeGreaterThan(4);
    // Without the cap, 63 copies of 1,600 lines 1,100 px long took resvg three seconds at 800 px.
    const { ms } = await render(out.svg);
    expect(ms).toBeLessThan(1_500);
  });

  it("allows a dash pattern only on a shape: on a group it would reach shapes defined elsewhere", () => {
    const out = clean(wrapDrawing('<g stroke-dasharray="1" style="stroke-dasharray:2"><path d="M0 0L400 0" stroke="red"/></g><use href="#x" stroke-dasharray="1"/>'));
    expect(out.svg).not.toContain("stroke-dasharray");
  });

  it("allows no stroke that does not scale: its dashes are in screen units, which the count cannot see", () => {
    // The attribute goes, so the stroke scales in both renderers and the count holds: 100 dashes.
    for (const effect of ["non-scaling-stroke", "inherit", "non-scaling-size"]) {
      const out = clean(wrapDrawing(`<g transform="scale(0.5)" vector-effect="non-scaling-stroke"><path d="M0 0L1000 0" stroke="red" vector-effect="${effect}" stroke-dasharray="5"/></g>`));
      expect(out.svg, effect).not.toContain("vector-effect");
      expect(out.svg, effect).toContain('stroke-dasharray="5"');
    }
    const style = clean(wrapDrawing('<path d="M0 0L1000 0" stroke="red" style="vector-effect:non-scaling-stroke;stroke-dasharray:5"/>'));
    expect(style.svg).not.toContain("vector-effect");
  });

  it("drops a dash pattern on the root, which every shape would inherit uncounted", async () => {
    const zigzag = `M0 0${"L400 400L0 0".repeat(7)}`;
    const paths = `<path d="${zigzag}" fill="none" stroke="black"/>`.repeat(31);
    for (const root of ['stroke-dasharray="0.0044"', 'style="stroke-dasharray:0.0044"']) {
      const out = clean(`<svg viewBox="0 0 400 400" ${root}><defs><g id="g">${paths}</g></defs>${'<use href="#g"/>'.repeat(64)}</svg>`);
      expect(out.svg, root).not.toContain("stroke-dasharray");
      const { ms } = await render(out.svg);
      expect(ms, root).toBeLessThan(1_500);
    }
  });

  it("drops a dash pattern the count cannot trust: a unit that depends on font size or the viewBox", async () => {
    const zigzag = `M0 0${"L400 400L0 0".repeat(28)}`;
    const cases = [
      // 1em is 16 units to the count and 0.02 units to a renderer.
      `<path font-size="0.02" stroke-dasharray="1em" d="${zigzag}" fill="none" stroke="black"/>`,
      `<g font-size="0.02"><path stroke-dasharray="1em" d="${zigzag}" fill="none" stroke="black"/></g>`,
      `<path stroke-dasharray="0.01%" d="${zigzag}" fill="none" stroke="black"/>`,
      `<path stroke-dasharray="1ex 2" d="${zigzag}" fill="none" stroke="black"/>`,
      // The geometry in a relative unit, the pattern in plain numbers.
      '<circle font-size="1000" r="10em" stroke="black" fill="none" stroke-dasharray="0.5"/>',
      '<rect width="100%" height="100%" stroke="black" fill="none" stroke-dasharray="0.5"/>',
    ];
    for (const shape of cases) {
      const out = clean(wrapDrawing(shape));
      expect(out.svg, shape.slice(0, 60)).not.toContain("stroke-dasharray");
      const { ms } = await render(out.svg);
      expect(ms, shape.slice(0, 60)).toBeLessThan(1_000);
    }
    // Plain numbers and px are counted, and kept when they are few.
    expect(clean(wrapDrawing('<circle r="60" stroke="black" fill="none" stroke-dasharray="20px, 10"/>')).svg).toContain("stroke-dasharray");
  });

  it("measures outlines as an upper bound: curves by their control points, arcs by their ellipse", () => {
    expect(pathLength("M0 0 L30 40 h10 v10 Z")).toBeCloseTo(50 + 10 + 10 + Math.hypot(40, 50));
    expect(pathLength("m0 0 l30 40 l-30 -40")).toBeCloseTo(100);
    expect(pathLength("M0 0 C0 10 10 10 10 0")).toBeCloseTo(30);
    expect(pathLength("M0 0 Q5 10 10 0 T20 0")).toBeCloseTo(4 * Math.hypot(5, 10));
    // Flags written with no separator, and radii too small to reach the end: stretched as the spec says.
    expect(pathLength("M0 0 a1 1 0 1120 0")).toBeCloseTo(2 * Math.PI * 10);
    expect(pathLength("M0 0 A1e9 1e9 0 1 1 1 0")).toBeGreaterThan(6e9);
    expect(pathLength("M0 0 L10 0 L10 x 20 20")).toBeCloseTo(10);
    expect(outlineLength("rect", { width: "50%", height: "10" })).toBe(2 * (200 + 10));
    expect(outlineLength("circle", { r: "1e309" })).toBe(Infinity);
    expect(dashPeriod("5")).toBe(10);
    expect(dashPeriod("4 2 1")).toBe(14);
    expect(dashPeriod("none")).toBeNull();
    expect(dashPeriod("0 0")).toBeNull();
    expect(dashPeriod("5 -1")).toBeNull();
    expect(dashesPerPeriod("5")).toBe(1);
    expect(dashesPerPeriod("4 2")).toBe(1);
    expect(dashesPerPeriod("4 2 1")).toBe(3);
    expect(dashesPerPeriod("1,2,3,4,5,6")).toBe(3);
  });

  it("counts the dashes in one repeat of a pattern, not the repeats", async () => {
    // One repeat of 400 units with 32 dashes in it: 63 times 0.01, then 390. Counted as repeats,
    // four of these paths made 32,000 dashes against a limit of 1,000 and took over a second.
    const pattern = `${"0.01 ".repeat(63)}390`;
    const path = `<path d="M0 0${"L400 0L0 0".repeat(122)}" fill="none" stroke="black" stroke-width="40" stroke-linecap="round" stroke-dasharray="${pattern}"/>`;
    const out = clean(wrapDrawing(path.repeat(4)));
    expect(out.svg).not.toContain("stroke-dasharray");
    expect((await render(out.svg)).ms).toBeLessThan(1_000);
    // The same pattern on a short line is a few dashes, and stays.
    expect(clean(wrapDrawing(`<line x2="400" stroke="black" stroke-dasharray="${pattern}"/>`)).svg).toContain("stroke-dasharray");
  });
});

describe("paint has a budget", () => {
  const GRADIENT = '<defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient></defs>';
  const count = (ops: readonly SvgOp[], tag: string) => tags(ops).filter((name) => name === tag).length;
  const free = (raw: string) => sanitizeSvg(raw, { idPrefix: "w1-a", limits: { maxPaint: Number.POSITIVE_INFINITY } });

  it("measures the box around a path, arcs and control points included", () => {
    expect(pathOutline("M10 10 H110 V60 Z")).toMatchObject({ width: 100, height: 50 });
    // A circle drawn as two arcs is as wide as the circle, not as the two points it passes through.
    const circle = pathOutline("M100 200 A100 100 0 1 0 300 200 A100 100 0 1 0 100 200");
    expect(circle.width).toBeCloseTo(200, 3);
    expect(circle.height).toBeCloseTo(200, 3);
    // A curve stays inside its control points.
    expect(pathOutline("M0 0 C0 300 400 300 400 0")).toMatchObject({ width: 400, height: 300 });
    expect(pathOutline("M0 0 l10 10 l10 -10")).toMatchObject({ width: 20, height: 10 });
    expect(pathOutline("")).toEqual({ length: 0, width: 0, height: 0 });
    expect(pointsOutline("0,0 30,40 -10,5", true)).toMatchObject({ width: 40, height: 40 });
  });

  it("sizes shapes from their attributes, percentages against the viewBox", () => {
    const view = { width: 800, height: 400 };
    expect(shapeSize("rect", { width: "50%", height: "100%" }, view)).toEqual({ width: 400, height: 400, outline: 1600 });
    expect(shapeSize("circle", { r: "1in" }, view)).toMatchObject({ width: 192, height: 192 });
    expect(shapeSize("ellipse", { rx: "30" }, view)).toMatchObject({ width: 60, height: 60 });
    expect(shapeSize("line", { x1: "-50", y1: "10", x2: "50", y2: "10" }, view)).toEqual({ width: 100, height: 0, outline: 100 });
    expect(shapeSize("text", {}, view)).toBeNull();
    // A thin stroke covers its outline. A thick one covers no more than the box around it.
    const square = { width: 100, height: 100, outline: 400 };
    expect(strokeArea(square, 1)).toBe(416);
    expect(strokeArea(square, 0)).toBe(0);
    // A zigzag 40,000 units long packed into the same box: its stroke cannot leave the box by more than its corners reach.
    expect(strokeArea({ width: 100, height: 100, outline: 40_000 }, 400)).toBe(1700 * 1700);
    expect(canvases(CANVAS_AREA * 3, 1, 1)).toBe(1);
    expect(canvases(CANVAS_AREA / 4, 2, 25)).toBe(1);
    expect(canvases(Number.POSITIVE_INFINITY, 0, 25)).toBe(0);
    expect(canvases(Number.NaN, 1, 25)).toBe(25);
  });

  it(`drops the shapes past ${SVG_LIMITS.maxPaint} canvases of fill, and what is left renders fast`, async () => {
    // 595 rectangles the size of the canvas with a gradient took the rasterizer 1.7 seconds, and
    // with a gradient stroke as well, over the 2.5 it gets.
    for (const rect of ['<rect width="400" height="400" fill="url(#g)"/>', '<rect width="400" height="400" fill="url(#g)" stroke="url(#g)" stroke-width="400"/>', '<rect width="400" height="400" fill="#07c" opacity="0.5"/>']) {
      const out = clean(wrapDrawing(`${GRADIENT}${rect.repeat(595)}`));
      expect(count(out.ops, "rect"), rect).toBeLessThanOrEqual(SVG_LIMITS.maxPaint + 1);
      expect(count(out.ops, "rect"), rect).toBeGreaterThan(10);
      expect(out.stats.paint).toBeLessThanOrEqual(SVG_LIMITS.maxPaint);
      const { ms } = await render(out.svg);
      expect(ms, rect).toBeLessThan(1_000);
    }
  });

  it("counts a shape inside a see-through or clipped group for the layer it is painted on", async () => {
    // The rasterizer paints such a group on a layer of up to 25 canvases before it puts it on the picture.
    const big = '<rect x="-800" y="-800" width="2000" height="2000" fill="#07c" fill-opacity="0.5"/>';
    const layered = clean(wrapDrawing(`<g opacity="0.9">${big.repeat(40)}</g>`));
    expect(count(layered.ops, "rect")).toBe(2);
    const plain = clean(wrapDrawing(`<g>${big.repeat(40)}</g>`));
    expect(count(plain.ops, "rect")).toBeGreaterThan(25);
    const seeThrough = clean(wrapDrawing(big.replace("<rect", '<rect opacity="0.5"').repeat(40)));
    expect(count(seeThrough.ops, "rect")).toBe(2);
    for (const out of [layered, plain, seeThrough]) expect((await render(out.svg)).ms).toBeLessThan(1_000);
  });

  it("counts copies where they are made: the stroke width and the fill that apply there", async () => {
    // Thin lines in defs, copied under a stroke the width of the canvas.
    const lines = `<defs><g id="a">${'<line x1="0" y1="0" x2="400" y2="400"/>'.repeat(30)}</g></defs>`;
    const thick = clean(wrapDrawing(`${GRADIENT}${lines}<g stroke="url(#g)" stroke-width="400">${'<use href="#a"/>'.repeat(15)}</g>`));
    expect(count(thick.ops, "use")).toBeLessThanOrEqual(1);
    const thin = clean(wrapDrawing(`${lines}<g stroke="#000" stroke-width="2">${'<use href="#a"/>'.repeat(15)}</g>`));
    expect(count(thin.ops, "use")).toBe(15);
    // Rectangles with no fill of their own under `fill="none"`, copied with a fill.
    const hollow = `<g fill="none"><g id="b">${'<rect width="400" height="400"/>'.repeat(30)}</g></g>`;
    const filled = clean(wrapDrawing(`${GRADIENT}${hollow}${'<use href="#b" fill="url(#g)"/>'.repeat(15)}`));
    expect(count(filled.ops, "use")).toBeLessThanOrEqual(1);
    const stillHollow = clean(wrapDrawing(`${hollow}<g fill="none">${'<use href="#b"/>'.repeat(15)}</g>`));
    expect(count(stillHollow.ops, "use")).toBe(15);
    // A copy that is enlarged costs the square of it: three small squares are three canvases at ten times the size.
    const dot = `<defs><g id="d">${'<rect width="40" height="40"/>'.repeat(3)}</g></defs>`;
    expect(count(clean(wrapDrawing(`${dot}${'<use href="#d"/>'.repeat(15)}`)).ops, "use")).toBe(15);
    expect(count(clean(wrapDrawing(`${dot}${'<use href="#d" transform="scale(10)"/>'.repeat(15)}`)).ops, "use")).toBe(9);
    for (const out of [thick, filled]) expect((await render(out.svg)).ms).toBeLessThan(1_000);
  });

  it("counts each character as a shape the size of its font", async () => {
    // 400 letters a thousand units tall, each see-through, took the rasterizer 1.9 seconds.
    const giant = clean(wrapDrawing('<text x="-300" y="700" font-size="1000" fill="#07c" opacity="0.5">M</text>'.repeat(400)));
    expect((giant.svg.match(/>M</g) ?? []).length).toBeLessThan(10);
    expect((await render(giant.svg)).ms).toBeLessThan(1_000);
    // In a copy too, at the font size of the place it is copied to.
    const copied = clean(wrapDrawing(`<defs><text id="t" x="-300" y="700">${"M".repeat(20)}</text></defs><g font-size="1000" opacity="0.5">${'<use href="#t"/>'.repeat(15)}</g>`));
    expect(count(copied.ops, "use")).toBe(0);
    // Ordinary text costs next to nothing.
    const label = clean(wrapDrawing(`<text x="20" y="40" font-size="24">${"A fox with headphones ".repeat(10)}</text>`));
    expect(label.svg).toContain("A fox with headphones ".repeat(10).trim());
    expect(label.stats.paint).toBeLessThan(2);
  });

  it("counts a clip's shapes once more for each thing it clips", async () => {
    const clip = `<defs><clipPath id="c">${'<rect x="-800" y="-800" width="2000" height="2000"/>'.repeat(60)}</clipPath></defs>`;
    const out = clean(wrapDrawing(`${GRADIENT}${clip}${'<rect width="400" height="400" fill="url(#g)" clip-path="url(#c)"/>'.repeat(8)}`));
    expect(out.svg).not.toContain("clip-path=");
    expect((await render(out.svg)).ms).toBeLessThan(1_000);
    const small = clean(wrapDrawing(`<defs><clipPath id="c"><circle cx="200" cy="200" r="100"/></clipPath></defs>${'<rect width="400" height="400" clip-path="url(#c)"/>'.repeat(8)}`));
    expect(small.svg.match(/clip-path=/g)).toHaveLength(8);
  });

  it("does not let a high miter limit throw a thin stroke across the canvas", () => {
    const out = clean(wrapDrawing('<path d="M200 200 l1 0 l-1 0.01" fill="none" stroke="#f00" stroke-width="40" stroke-miterlimit="10000"/>'));
    expect(out.svg).not.toContain("stroke-miterlimit");
  });

  it("leaves line art, small shapes, and every real drawing alone", () => {
    // 300 long strokes with no fill: a box each the size of the canvas, and almost no paint.
    const strokes = clean(wrapDrawing(`<g fill="none" stroke="#000" stroke-width="2">${'<path d="M0 0 C100 400 300 0 400 400"/>'.repeat(300)}</g>`));
    expect(count(strokes.ops, "path")).toBe(300);
    const own = clean(wrapDrawing('<path d="M0 0 C100 400 300 0 400 400" fill="none" stroke="#000"/>'.repeat(300)));
    expect(count(own.ops, "path")).toBe(300);
    const dots = clean(wrapDrawing(Array.from({ length: 590 }, (_, i) => `<circle cx="${(i * 37) % 400}" cy="${(i * 91) % 400}" r="6" opacity="0.6" stroke="#000"/>`).join("")));
    expect(count(dots.ops, "circle")).toBe(590);
    expect(dots.stats.paint).toBeLessThan(2);

    const drawings = fixtures().map((fixture) => ({ name: fixture.name, raw: fixture.raw }));
    for (const file of fs.readdirSync("replays").filter((name) => name.endsWith(".json"))) {
      const replay = JSON.parse(fs.readFileSync(path.join("replays", file), "utf8")) as { sides: Record<string, { deltas: [number, string, string, number][] }> };
      for (const side of ["a", "b"]) {
        drawings.push({ name: `${file}:${side}`, raw: replay.sides[side].deltas.filter((delta) => delta[1] === "c").map((delta) => delta[2]).join("") });
      }
    }
    expect(drawings.length).toBeGreaterThan(30);
    for (const drawing of drawings) {
      const limited = clean(drawing.raw);
      // The busiest of 199 real drawings measured came to 3.6.
      expect(limited.stats.paint, drawing.name).toBeLessThan(SVG_LIMITS.maxPaint / 6);
      expect(limited.ops, drawing.name).toEqual(free(drawing.raw).ops);
    }
  });
});

describe("the renderer's child process", () => {
  it("renders the same bytes as a render in this process, text included", async () => {
    const out = clean(wrapDrawing('<text x="20" y="200" font-size="40">Hello booth</text><circle cx="200" cy="200" r="80" fill="orange"/>'));
    const { png } = await render(out.svg, 400);
    expect(png.equals(rasterizeSync(out.svg, { width: 400 }))).toBe(true);
  });

  it("survives a drawing that crashes resvg: that render fails, and the next one works", async () => {
    // The raw cycle, straight to resvg. The engine would never let it through.
    const raw = referenceCycle("mask");
    // A crash, or the time limit: where the system writes a core dump first (apport on Ubuntu holds
    // the dead process for seconds on the first crash of a day), the exit can arrive after the limit.
    await expect(renderer.render(raw, resvgOptions(raw))).rejects.toThrow(/renderer stopped \(SIGSEGV\)|took over 4000 ms/);
    const { png } = await render(clean(raw).svg);
    expect(png.subarray(0, 8).toString("hex")).toBe(PNG);
  });

  it("stops a render that runs past the time limit, and the next one works", async () => {
    const logs: string[] = [];
    const slow = new RasterProcess({ timeoutMs: 250, log: (message) => logs.push(message) });
    try {
      const raw = dashedZigzag(1_600, "0.5", 10);
      const started = performance.now();
      await expect(slow.render(raw, resvgOptions(raw))).rejects.toThrow(/took over 250 ms/);
      expect(performance.now() - started).toBeLessThan(2_000);
      const fine = clean(wrapDrawing("")).svg;
      await expect(slow.render(fine, resvgOptions(fine))).resolves.toBeInstanceOf(Buffer);
      expect(logs.some((line) => line.includes("Restarting the renderer"))).toBe(true);
    } finally {
      slow.close();
    }
  });

  it("fails the render when the child cannot start, never renders in this process, and tries again later", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "raster-test-"));
    const workerFile = path.join(dir, "worker.cjs");
    const logs: string[] = [];
    const broken = new RasterProcess({ workerFile, log: (message) => logs.push(message), restartAfterMs: 150 });
    const svg = clean(wrapDrawing("")).svg;
    try {
      // No such file: the child exits before it is ready, three times.
      await expect(broken.render(svg, resvgOptions(svg))).rejects.toThrow(/could not start/);
      expect(logs.join("\n")).toMatch(/Drawings get no PNG until it starts/);
      expect(logs.join("\n")).not.toMatch(/server process/);
      // Until the next try, renders fail at once.
      await expect(broken.render(svg, resvgOptions(svg))).rejects.toThrow(/not running/);
      // The worker appears. After the wait the next render starts it.
      fs.writeFileSync(workerFile, 'process.on("message", (m) => process.send({ id: m.id, png: new Uint8Array([7, 7, 7]) })); process.send({ ready: true });');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect([...(await broken.render(svg, resvgOptions(svg)))]).toEqual([7, 7, 7]);
    } finally {
      broken.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not wait forever for a child that never says it is ready", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "raster-test-"));
    const workerFile = path.join(dir, "worker.cjs");
    // Starts, and then does nothing: what a fork that the system refused looks like from here.
    fs.writeFileSync(workerFile, "setInterval(() => undefined, 1000);");
    const logs: string[] = [];
    const stuck = new RasterProcess({ workerFile, timeoutMs: 100, log: (message) => logs.push(message), restartAfterMs: 60_000 });
    const svg = clean(wrapDrawing("")).svg;
    try {
      const started = performance.now();
      await expect(stuck.render(svg, resvgOptions(svg))).rejects.toThrow(/could not start/);
      expect(performance.now() - started).toBeLessThan(3_000);
      expect(logs.filter((line) => line.includes("did not start"))).toHaveLength(3);
    } finally {
      stuck.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the child none of the server's secrets", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "raster-test-"));
    const workerFile = path.join(dir, "worker.cjs");
    // Answers every render with the names of its own environment variables.
    fs.writeFileSync(
      workerFile,
      'process.on("message", (m) => process.send({ id: m.id, png: new TextEncoder().encode(JSON.stringify(Object.keys(process.env))) })); process.send({ ready: true });',
    );
    const before = { key: process.env.AKAMAI_API_KEY, token: process.env.ADMIN_TOKEN };
    process.env.AKAMAI_API_KEY = "fake-key-for-the-child-test";
    process.env.ADMIN_TOKEN = "fake-token-for-the-child-test";
    const probe = new RasterProcess({ workerFile, log: () => undefined });
    try {
      const names = JSON.parse((await probe.render("<svg/>", {})).toString("utf8")) as string[];
      expect(names).not.toContain("AKAMAI_API_KEY");
      expect(names).not.toContain("ADMIN_TOKEN");
      for (const name of names) expect(["PATH", "SystemRoot", "windir", "TEMP", "TMP", "TMPDIR"], name).toContain(name);
    } finally {
      probe.close();
      fs.rmSync(dir, { recursive: true, force: true });
      if (before.key === undefined) delete process.env.AKAMAI_API_KEY;
      else process.env.AKAMAI_API_KEY = before.key;
      if (before.token === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = before.token;
    }
  });
});

describe("drawings that broke the rasterizer, after the engine", () => {
  it("renders the gradient that a second id pointed back at itself", async () => {
    // resvg resolves a reference to the last element with an id. Raw, this walks O, B, A, B, A without end.
    const raw =
      '<svg viewBox="0 0 400 400"><rect width="10" height="10"/><linearGradient id="A"><stop offset="0" stop-color="red"/></linearGradient>' +
      '<linearGradient id="B" href="#A"/><linearGradient id="O" href="#B"/><rect width="100" height="100" fill="url(#O)"/><linearGradient id="A" href="#B"/></svg>';
    const out = clean(raw);
    expect(out.svg.match(/id="/g)).toHaveLength(3);
    const { png, ms } = await render(out.svg);
    expect(png.subarray(0, 8).toString("hex")).toBe(PNG);
    expect(ms).toBeLessThan(1_000);
  });

  it("renders a clip whose id a heavier clipPath claimed later, at the cost of the first", async () => {
    const light = '<clipPath id="c"><rect width="400" height="400"/></clipPath>';
    const clipped = '<rect width="400" height="400" fill="red" clip-path="url(#c)"/>'.repeat(8);
    const heavy = `<clipPath id="c">${'<circle cx="200" cy="200" r="150"/>'.repeat(500)}</clipPath>`;
    const out = clean(wrapDrawing(`${light}${clipped}${heavy}`));
    expect(out.svg.match(/id="/g)).toHaveLength(1);
    const { ms } = await render(out.svg);
    expect(ms).toBeLessThan(1_000);
  });

  it("renders thirty nested scale(2), which aborted the rasterizer", async () => {
    const raw = wrapDrawing(`${'<g transform="scale(2)">'.repeat(30)}<line x2="400" y2="400" stroke="black" stroke-dasharray="8 4"/>${"</g>".repeat(30)}`);
    const { png, ms } = await render(clean(raw).svg);
    expect(png.subarray(0, 8).toString("hex")).toBe(PNG);
    expect(ms).toBeLessThan(1_000);
    for (const transform of ["scale(1000) scale(1000) scale(1000)", "matrix(1e9 0 0 1e9 0 0)", "scale(1e308)"]) {
      const out = clean(wrapDrawing(`<g transform="${transform}"><line x2="400" y2="400" stroke="black" stroke-dasharray="8 4"/></g>`));
      expect(out.svg, transform).not.toContain("transform");
      await expect(render(out.svg)).resolves.toBeTruthy();
    }
  });

  it("renders 599 circles that asked for a radius of 1e30, without the memory", async () => {
    const out = clean(wrapDrawing('<circle r="1e30"/>'.repeat(599)));
    expect(out.svg).not.toContain("1e30");
    const { ms } = await render(out.svg);
    expect(ms).toBeLessThan(1_000);
  });

  it("renders see-through groups, nested svgs, and stacked text within the time a real drawing takes", async () => {
    const cases = [
      '<g opacity="0.9"><rect width="400" height="400" fill="#369"/></g>'.repeat(299),
      '<svg><rect width="400" height="400" fill="#369"/></svg>'.repeat(299),
      `<text font-size="3000" letter-spacing="-2800">${"W".repeat(280)}</text>`.repeat(100),
      `<text>${'<tspan x="0" y="100">'.repeat(1)}${"W".repeat(280)}</tspan></text>`.repeat(100),
    ];
    for (const body of cases) {
      const { ms } = await render(clean(wrapDrawing(body)).svg);
      expect(ms, body.slice(0, 50)).toBeLessThan(2_000);
    }
  });
});

describe("one picture for the crowd and the judge: what the rasterizer paints", () => {
  /** The color of the middle pixel of a square filled with `fill`, over white. */
  function painted(fill: string): string {
    const out = clean(`<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="white"/><rect width="10" height="10" fill="${fill}"/></svg>`);
    const { width, pixels } = renderPixels(out.svg, { width: 10, background: null });
    const at = (5 * width + 5) * 4;
    return [...pixels.subarray(at, at + 3)].join(",");
  }

  it("paints every color the engine lets through as a browser would", () => {
    const cases: Array<[string, string]> = [
      ["#f00", "255,0,0"],
      ["#0000ff80", "127,127,255"],
      ["red", "255,0,0"],
      ["SkyBlue", "135,206,235"],
      ["rebeccapurple", "102,51,153"],
      ["rgb(0, 128, 0)", "0,128,0"],
      ["rgb(100% 0% 0%)", "255,0,0"],
      ["rgb(255 0 0 / 50%)", "255,127,127"],
      ["rgba(0,0,255,0.5)", "127,127,255"],
      ["hsl(120, 100%, 25%)", "0,128,0"],
      ["hsl(240deg 100% 50% / 0.5)", "127,127,255"],
      ["transparent", "255,255,255"],
      // A browser paints the white underneath for these. So must the PNG: the attribute is dropped,
      // and with no fill at all both paint black. What matters is that they agree.
    ];
    for (const [fill, rgb] of cases) {
      const [r, g, b] = painted(fill).split(",").map(Number);
      const [er, eg, eb] = rgb.split(",").map(Number);
      // One step of rounding either way.
      expect(Math.abs(r - er) + Math.abs(g - eg) + Math.abs(b - eb), `${fill} painted ${r},${g},${b}`).toBeLessThanOrEqual(3);
    }
  });

  it("hides nothing from the page that the PNG shows: text with a see-through fill stays out of both", () => {
    // `rgb(0 0 0 / 0)` is invisible in a browser. The rasterizer could not read it and painted the text black.
    const out = clean('<svg viewBox="0 0 400 400"><rect width="400" height="400" fill="#F4F1EA"/><text x="20" y="200" font-size="34" font-weight="bold" fill="rgb(0 0 0 / 0)">a t-rex eating ramen</text></svg>');
    expect(out.svg).toContain('fill="rgba(0,0,0,0)"');
    const { pixels } = renderPixels(out.svg, { width: 200, background: null });
    let dark = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 100) dark += 1;
    expect(dark).toBe(0);
  });
});
