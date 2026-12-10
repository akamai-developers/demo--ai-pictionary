import { describe, expect, it } from "vitest";
import { COLORS } from "@config/brand";
import { sanitizeSvg } from "@/server/svg/engine";
import { DEFAULT_PNG_SIZE, rasterize, rasterizeSync, renderPixels } from "@/server/svg/raster";
import { SVG_FONT } from "@/shared/svg-schema";
import { fixtures } from "../helpers/svg";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function hex(color: string): [number, number, number] {
  const value = Number.parseInt(color.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function pixel(image: { width: number; pixels: Buffer }, x: number, y: number): [number, number, number, number] {
  const at = (y * image.width + x) * 4;
  return [image.pixels[at], image.pixels[at + 1], image.pixels[at + 2], image.pixels[at + 3]];
}

/** Width in pixels of everything darker than mid-grey. */
function inkWidth(image: { width: number; height: number; pixels: Buffer }): number {
  let min = Infinity;
  let max = -Infinity;
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      if (pixel(image, x, y)[0] < 128) {
        min = Math.min(min, x);
        max = Math.max(max, x);
      }
    }
  }
  return max - min;
}

function textSvg(text: string, fontFamily: string): string {
  return sanitizeSvg(
    `<svg viewBox="0 0 400 100"><text x="10" y="70" font-size="48" font-family="${fontFamily}" fill="#000">${text}</text></svg>`,
    { idPrefix: "r1-a" },
  ).svg;
}

describe("rasterizer", () => {
  const circle = sanitizeSvg('<svg viewBox="0 0 400 400"><circle cx="200" cy="200" r="100" fill="#FF0000"/></svg>', {
    idPrefix: "r1-a",
  }).svg;

  it("writes an 800 x 800 PNG by default", () => {
    const png = rasterizeSync(circle);
    expect(png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(png.readUInt32BE(16)).toBe(DEFAULT_PNG_SIZE);
    expect(png.readUInt32BE(20)).toBe(DEFAULT_PNG_SIZE);
  });

  it("renders the same bytes on a worker thread", async () => {
    expect(await rasterize(circle)).toEqual(rasterizeSync(circle));
  });

  it("scales to the width asked for", () => {
    const image = renderPixels(circle, { width: 256 });
    expect([image.width, image.height]).toEqual([256, 256]);
  });

  it("paints the paper color behind the drawing, or nothing when asked", () => {
    const image = renderPixels(circle);
    expect(pixel(image, 5, 5)).toEqual([...hex(COLORS.paper), 255]);
    expect(pixel(image, 400, 400)).toEqual([255, 0, 0, 255]);
    expect(pixel(renderPixels(circle, { background: null }), 5, 5)[3]).toBe(0);
  });

  it("refuses an empty drawing", () => {
    expect(() => rasterizeSync("")).toThrow(/empty/);
  });

  it("draws text with the bundled sans font whatever family the model asked for", () => {
    for (const family of ["Arial", "Helvetica Neue", "Comic Sans MS, cursive", "serif"]) {
      const svg = textSvg("Hello", family);
      expect(svg).toContain(`font-family="${SVG_FONT.sans}"`);
      expect(inkWidth(renderPixels(svg))).toBeGreaterThan(100);
    }
  });

  it("draws monospace families with the bundled mono font", () => {
    // In a monospace font, eight i's are as wide as eight W's.
    const narrow = inkWidth(renderPixels(textSvg("iiiiiiii", "Courier New, monospace")));
    const wide = inkWidth(renderPixels(textSvg("WWWWWWWW", "Courier New, monospace")));
    expect(Math.abs(narrow - wide)).toBeLessThan(wide * 0.12);
    // In the sans font they are not.
    const sansNarrow = inkWidth(renderPixels(textSvg("iiiiiiii", "Arial")));
    const sansWide = inkWidth(renderPixels(textSvg("WWWWWWWW", "Arial")));
    expect(sansNarrow).toBeLessThan(sansWide * 0.5);
  });

  it("renders bold text heavier than regular", () => {
    const ink = (weight: string) => {
      const svg = sanitizeSvg(
        `<svg viewBox="0 0 400 100"><text x="10" y="70" font-size="48" font-weight="${weight}" fill="#000">Bold</text></svg>`,
        { idPrefix: "r1-a" },
      ).svg;
      const image = renderPixels(svg);
      let dark = 0;
      for (let i = 0; i < image.pixels.length; i += 4) if (image.pixels[i] < 128) dark++;
      return dark;
    };
    expect(ink("bold")).toBeGreaterThan(ink("normal") * 1.2);
  });

  it("renders every fixture with something on the paper", () => {
    const paper = hex(COLORS.paper);
    for (const { name, raw } of fixtures()) {
      const image = renderPixels(sanitizeSvg(raw, { idPrefix: "r1-a" }).svg, { width: 200 });
      let painted = 0;
      for (let i = 0; i < image.pixels.length; i += 4) {
        if (image.pixels[i] !== paper[0] || image.pixels[i + 1] !== paper[1] || image.pixels[i + 2] !== paper[2]) painted++;
      }
      expect(painted / (image.width * image.height), name).toBeGreaterThan(0.2);
    }
  });
});
