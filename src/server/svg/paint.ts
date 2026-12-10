/**
 * How much canvas a drawing paints.
 *
 * The engine's other limits count things: elements, copies, dashes, layers.
 * None of them is about size. 595 rectangles the size of the canvas, each
 * with a gradient, took the rasterizer 2.4 seconds, which is all the time a
 * render gets, and a browser paints the same area again on every frame of
 * an entrance. So the engine adds up what each shape can cover, in
 * canvases, and drops the shapes past `maxPaint` (config/arena.ts).
 *
 * Every number here is an upper bound made from the element's own
 * attributes:
 * - a fill covers at most the box around the shape;
 * - a stroke covers at most the outline's length times its width, plus the
 *   joins, and never more than the box around the stroked shape.
 *
 * One shape never counts for more than one canvas: the rest of it is off
 * the edge and is not painted. Inside a see-through or clipped group the
 * rasterizer paints on a layer of up to LAYER_CANVASES canvases first, so
 * there a shape counts for up to that.
 *
 * Each character of text is a shape the size of its font: 400 letters a
 * thousand units tall, each see-through, took the rasterizer 1.9 seconds.
 */

import { SVG_CANVAS } from "@/shared/svg-schema";
import { pathOutline, pointsOutline } from "./outline";

/** The canvas, in the units a drawing is scaled to. */
export const CANVAS_AREA = SVG_CANVAS * SVG_CANVAS;

/** The largest layer resvg makes for a group: five canvases wide and five high. */
export const LAYER_CANVASES = 25;

/**
 * How far a mitered corner reaches past the outline, in stroke widths, and
 * so how much area the corners of one shape can add, in stroke widths
 * squared. The engine keeps `stroke-miterlimit` at 4 or less (the default),
 * which puts the tip of a corner at most 2 widths out.
 */
const JOIN_REACH = 4;
const JOIN_AREA = 16;

/** The largest font size the engine keeps. An `em` is counted as this much: what `font-size` is here is not tracked. */
const EM = 1_000;

const LENGTH_RE = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([a-z%]*)\s*$/i;
const UNITS: Record<string, number> = { "": 1, px: 1, pt: 4 / 3, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, em: EM };

/** The viewBox's width and height: what a percentage is a share of. */
export interface View {
  width: number;
  height: number;
}

/** A length in user units, with its sign. 0 when it is not a number. */
function signed(value: string | undefined, percentOf: number): number {
  if (!value) return 0;
  const match = LENGTH_RE.exec(value);
  if (!match) return 0;
  const unit = match[2].toLowerCase();
  const length = Number(match[1]) * (unit === "%" ? percentOf / 100 : (UNITS[unit] ?? 1));
  return Number.isNaN(length) ? 0 : length;
}

/** A length in user units, as a size: never negative. */
export function units(value: string | undefined, percentOf: number): number {
  return Math.abs(signed(value, percentOf));
}

/** What a percentage of "the viewport" means for a radius or a stroke width (SVG's normalized diagonal). */
export function viewDiagonal(view: View): number {
  return Math.hypot(view.width, view.height) / Math.SQRT2;
}

/** The box around a shape and the length of its outline, in its own user units. */
export interface ShapeSize {
  width: number;
  height: number;
  outline: number;
}

/** The size of a shape from its attributes, or null for an element that is not one of the basic shapes. */
export function shapeSize(tag: string, attrs: Readonly<Record<string, string>>, view: View): ShapeSize | null {
  switch (tag) {
    case "rect": {
      const width = units(attrs.width, view.width);
      const height = units(attrs.height, view.height);
      return { width, height, outline: 2 * (width + height) };
    }
    case "circle": {
      const r = units(attrs.r, viewDiagonal(view));
      return { width: 2 * r, height: 2 * r, outline: 2 * Math.PI * r };
    }
    case "ellipse": {
      // One radius alone stands for both, as a browser draws it.
      const rxOwn = units(attrs.rx, view.width);
      const ryOwn = units(attrs.ry, view.height);
      const rx = rxOwn || ryOwn;
      const ry = ryOwn || rxOwn;
      return { width: 2 * rx, height: 2 * ry, outline: 2 * Math.PI * Math.max(rx, ry) };
    }
    case "line": {
      const width = Math.abs(signed(attrs.x2, view.width) - signed(attrs.x1, view.width));
      const height = Math.abs(signed(attrs.y2, view.height) - signed(attrs.y1, view.height));
      return { width, height, outline: Math.hypot(width, height) };
    }
    case "polyline":
    case "polygon": {
      const outline = pointsOutline(attrs.points ?? "", tag === "polygon");
      return { width: outline.width, height: outline.height, outline: outline.length };
    }
    case "path": {
      const outline = pathOutline(attrs.d ?? "");
      return { width: outline.width, height: outline.height, outline: outline.length };
    }
    default:
      return null;
  }
}

/**
 * One character of text at this font size, as a shape. Glyphs are narrower
 * than they are tall, descenders included, and the outline of a letter is a
 * few times its height.
 */
export function glyphSize(fontSize: number): ShapeSize {
  return { width: fontSize, height: 1.2 * fontSize, outline: 8 * fontSize };
}

/** The most a fill of this shape covers, in user units squared. A line has no inside. */
export function fillArea(tag: string, size: ShapeSize): number {
  return tag === "line" ? 0 : size.width * size.height;
}

/**
 * The most a stroke of this width covers on a shape of unknown box: what
 * the engine adds up for shapes whose stroke width comes from somewhere
 * else (an ancestor, or the place a `<use>` copies them to).
 */
export function looseStrokeArea(outline: number, shapes: number, width: number): number {
  if (!(width > 0)) return 0;
  return outline * width + JOIN_AREA * shapes * width * width;
}

/** The most a stroke of this width covers on this shape, in user units squared. */
export function strokeArea(size: ShapeSize, width: number): number {
  if (!(width > 0)) return 0;
  const reach = JOIN_REACH * width;
  return Math.min((size.width + reach) * (size.height + reach), looseStrokeArea(size.outline, 1, width));
}

/**
 * An area in user units as a share of the canvas, for a shape enlarged
 * `scale` times in all. Never more than `most`, and `most` when the numbers
 * make no sense (infinity times zero).
 */
export function canvases(area: number, scale: number, most: number): number {
  if (area === 0 || scale === 0) return 0;
  const share = (area * scale * scale) / CANVAS_AREA;
  return share <= most ? share : most;
}
