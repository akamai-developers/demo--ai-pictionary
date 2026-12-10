/**
 * Outline lengths, so the engine can count the dashes a `stroke-dasharray`
 * makes before any renderer has to. A dash pattern of 0.5 along a long
 * zigzag is a million dashes: over a second and 700 MB in resvg, twenty
 * seconds in the browser for ten copies, from a few kilobytes of text.
 *
 * Each length is an upper bound in the shape's own user units: curves count
 * their control polygon, arcs the ellipse they lie on, so a hostile path
 * cannot hide its length. Transforms scale the outline and the dash pattern
 * alike, so the count does not depend on them.
 */

import { SVG_CANVAS } from "@/shared/svg-schema";

const NUMBER = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const COMMAND = /[MmZzLlHhVvCcSsQqTtAa]/;
const SEPARATOR = /[\s,]/;

/** User units per unit, roughly. Percentages count against the 400-unit canvas. */
const UNIT_SCALE: Record<string, number> = {
  "": 1,
  px: 1,
  "%": SVG_CANVAS / 100,
  em: 16,
  ex: 8,
  pt: 4 / 3,
  pc: 16,
  mm: 96 / 25.4,
  cm: 96 / 2.54,
  in: 96,
};

/** A length attribute in user units, or 0 when it is not a number. */
export function userUnits(value: string | undefined): number {
  if (!value) return 0;
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([a-z%]*)\s*$/i.exec(value);
  if (!match) return 0;
  const number = Number(match[1]);
  const scale = UNIT_SCALE[match[2].toLowerCase()] ?? 1;
  return Number.isFinite(number) ? number * scale : Infinity;
}

const DASH_ITEM = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)([a-z%]*)$/i;

/**
 * The length of one repeat of a dash pattern, or null when the pattern
 * makes no dashes: `none`, a keyword, all zeros, or a negative value (an
 * error, which renderers draw solid). An odd list repeats to make it even,
 * as the spec says. Infinity for a pattern too long to repeat.
 */
export function dashPeriod(value: string): number | null {
  const items = value.trim().split(/[\s,]+/).filter(Boolean);
  if (items.length === 0) return null;
  let sum = 0;
  for (const item of items) {
    const match = DASH_ITEM.exec(item);
    if (!match) return null;
    const length = Number(match[1]) * (UNIT_SCALE[match[2].toLowerCase()] ?? 1);
    if (Number.isNaN(length) || length < 0) return null;
    sum += length;
  }
  if (sum <= 0) return null;
  return items.length % 2 === 1 ? sum * 2 : sum;
}

/**
 * Dashes in one repeat of a pattern: one for each pair of numbers. An odd
 * list is doubled first, so it has as many dashes as it has numbers. "0.01"
 * 63 times and then "390" is one repeat of 400 units with 32 dashes in it.
 */
export function dashesPerPeriod(value: string): number {
  const items = value.trim().split(/[\s,]+/).filter(Boolean).length;
  return Math.max(1, items % 2 === 1 ? items : items / 2);
}

/** Repeats of a pattern of this period along this outline. One for a pattern longer than the outline. */
export function dashCount(length: number, period: number): number {
  if (!Number.isFinite(period)) return 1;
  return Math.max(1, Math.ceil(length / period));
}

class Scanner {
  private i = 0;
  constructor(private readonly text: string) {}

  private skip(): void {
    while (this.i < this.text.length && SEPARATOR.test(this.text[this.i])) this.i++;
  }

  command(): string | null {
    this.skip();
    const c = this.text[this.i];
    if (c === undefined || !COMMAND.test(c)) return null;
    this.i++;
    return c;
  }

  number(): number | null {
    this.skip();
    NUMBER.lastIndex = this.i;
    const match = NUMBER.exec(this.text);
    if (!match) return null;
    this.i = NUMBER.lastIndex;
    return Number(match[0]);
  }

  /** Arc flags are one character each and may be written with no space after them. */
  flag(): number | null {
    this.skip();
    const c = this.text[this.i];
    if (c !== "0" && c !== "1") return null;
    this.i++;
    return c === "1" ? 1 : 0;
  }

  /** Reads `count` numbers, or none at all (and rewinds) when the next one is missing. */
  numbers(count: number): number[] | null {
    const start = this.i;
    const out: number[] = [];
    for (let n = 0; n < count; n++) {
      const value = this.number();
      if (value === null) {
        this.i = start;
        return null;
      }
      out.push(value);
    }
    return out;
  }

  arc(): number[] | null {
    const start = this.i;
    const radii = this.numbers(3);
    const large = radii && this.flag();
    const sweep = large !== null && radii ? this.flag() : null;
    const end = sweep !== null ? this.numbers(2) : null;
    if (!radii || large === null || sweep === null || !end) {
      this.i = start;
      return null;
    }
    return [...radii, large, sweep, ...end];
  }
}

const dist = (x0: number, y0: number, x1: number, y1: number) => Math.hypot(x1 - x0, y1 - y0);

/**
 * An elliptical arc from (x0, y0) to (x, y): the longest it can be (half or
 * all of its ellipse) and a circle it lies inside (the ellipse's center and
 * larger radius). After the spec's radius correction (SVG 2, B.2.5), which
 * stretches radii too small to reach the end point. `radius` 0 means the
 * arc is the straight line.
 */
function arcBounds(
  x0: number,
  y0: number,
  rxIn: number,
  ryIn: number,
  degrees: number,
  large: number,
  sweep: number,
  x: number,
  y: number,
): { length: number; cx: number; cy: number; radius: number } {
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx === 0 || ry === 0) return { length: dist(x0, y0, x, y), cx: x0, cy: y0, radius: 0 };
  const phi = (degrees * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x0 - x) / 2;
  const dy = (y0 - y) / 2;
  const x1 = cos * dx + sin * dy;
  const y1 = -sin * dx + cos * dy;
  const lambda = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lambda > 1) {
    rx *= Math.sqrt(lambda);
    ry *= Math.sqrt(lambda);
  }
  // The center (SVG 2, B.2.4). Zero over zero when the end points meet: the arc is not drawn.
  const under = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  const over = Math.max(0, rx * rx * ry * ry - under);
  const coef = under > 0 ? (large === sweep ? -1 : 1) * Math.sqrt(over / under) : 0;
  const cxp = (coef * rx * y1) / ry;
  const cyp = (-coef * ry * x1) / rx;
  // An ellipse fits inside the circle of its larger radius.
  const radius = Math.max(rx, ry);
  return {
    length: (large ? 2 : 1) * Math.PI * radius,
    cx: cos * cxp - sin * cyp + (x0 + x) / 2,
    cy: sin * cxp + cos * cyp + (y0 + y) / 2,
    radius,
  };
}

/** What a path or a points list covers: the length of its outline and the box around it. Upper bounds. */
export interface Outline {
  length: number;
  width: number;
  height: number;
}

class Box {
  private minX = Infinity;
  private minY = Infinity;
  private maxX = -Infinity;
  private maxY = -Infinity;

  add(x: number, y: number, radius = 0): void {
    if (x - radius < this.minX) this.minX = x - radius;
    if (y - radius < this.minY) this.minY = y - radius;
    if (x + radius > this.maxX) this.maxX = x + radius;
    if (y + radius > this.maxY) this.maxY = y + radius;
  }

  get width(): number {
    return this.maxX >= this.minX ? this.maxX - this.minX : 0;
  }

  get height(): number {
    return this.maxY >= this.minY ? this.maxY - this.minY : 0;
  }
}

/** Outline length of path data, up to the first error, as browsers draw it. */
export function pathLength(d: string): number {
  return pathOutline(d).length;
}

/**
 * Outline length of path data and the box around it, up to the first
 * error, as browsers draw it. The box holds every point and control point,
 * so the curve is inside it.
 */
export function pathOutline(d: string): Outline {
  const scan = new Scanner(d);
  const box = new Box();
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  /** The last control point, for S and T. */
  let cx = 0;
  let cy = 0;
  let previous = "";
  let total = 0;

  for (;;) {
    const command = scan.command();
    if (command === null) break;
    const upper = command.toUpperCase();
    const rel = command !== upper;
    if (upper === "Z") {
      total += dist(x, y, startX, startY);
      x = startX;
      y = startY;
      previous = "Z";
      continue;
    }
    // Where this command starts from. A moveto adds the point it goes to.
    if (upper !== "M") box.add(x, y);
    let first = true;
    for (;;) {
      const ox = rel ? x : 0;
      const oy = rel ? y : 0;
      let read = true;
      switch (upper) {
        case "M":
        case "L":
        case "T": {
          const p = scan.numbers(2);
          if (!p) {
            read = false;
            break;
          }
          const nx = ox + p[0];
          const ny = oy + p[1];
          if (upper === "M" && first) {
            startX = nx;
            startY = ny;
          } else if (upper === "T") {
            const [qx, qy] = previous === "Q" || previous === "T" ? [2 * x - cx, 2 * y - cy] : [x, y];
            total += dist(x, y, qx, qy) + dist(qx, qy, nx, ny);
            box.add(qx, qy);
            cx = qx;
            cy = qy;
          } else {
            total += dist(x, y, nx, ny);
          }
          box.add(nx, ny);
          x = nx;
          y = ny;
          break;
        }
        case "H":
        case "V": {
          const p = scan.numbers(1);
          if (!p) {
            read = false;
            break;
          }
          const nx = upper === "H" ? ox + p[0] : x;
          const ny = upper === "V" ? oy + p[0] : y;
          total += dist(x, y, nx, ny);
          box.add(nx, ny);
          x = nx;
          y = ny;
          break;
        }
        case "C":
        case "S":
        case "Q": {
          const count = upper === "C" ? 6 : 4;
          const p = scan.numbers(count);
          if (!p) {
            read = false;
            break;
          }
          let points: number[];
          if (upper === "C") points = [ox + p[0], oy + p[1], ox + p[2], oy + p[3], ox + p[4], oy + p[5]];
          else if (upper === "S") {
            const [rx, ry] = previous === "C" || previous === "S" ? [2 * x - cx, 2 * y - cy] : [x, y];
            points = [rx, ry, ox + p[0], oy + p[1], ox + p[2], oy + p[3]];
          } else points = [ox + p[0], oy + p[1], ox + p[2], oy + p[3]];
          let px = x;
          let py = y;
          for (let i = 0; i < points.length; i += 2) {
            total += dist(px, py, points[i], points[i + 1]);
            px = points[i];
            py = points[i + 1];
            box.add(px, py);
          }
          cx = points[points.length - 4];
          cy = points[points.length - 3];
          x = px;
          y = py;
          break;
        }
        case "A": {
          const p = scan.arc();
          if (!p) {
            read = false;
            break;
          }
          const nx = ox + p[5];
          const ny = oy + p[6];
          const arc = arcBounds(x, y, p[0], p[1], p[2], p[3], p[4], nx, ny);
          total += arc.length;
          if (arc.radius > 0) box.add(arc.cx, arc.cy, arc.radius);
          box.add(nx, ny);
          x = nx;
          y = ny;
          break;
        }
      }
      if (!read) break;
      // After a moveto, more pairs are linetos.
      previous = upper === "M" ? "L" : upper;
      first = false;
      if (!Number.isFinite(total)) return { length: Infinity, width: Infinity, height: Infinity };
    }
  }
  return { length: total, width: box.width, height: box.height };
}

/** Outline length of a points list. */
export function pointsLength(points: string, closed: boolean): number {
  return pointsOutline(points, closed).length;
}

/** Outline length of a points list and the box around it. */
export function pointsOutline(points: string, closed: boolean): Outline {
  const numbers = (points.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g) ?? []).map(Number);
  const box = new Box();
  let total = 0;
  for (let i = 0; i + 1 < numbers.length; i += 2) box.add(numbers[i], numbers[i + 1]);
  for (let i = 2; i + 1 < numbers.length; i += 2) total += dist(numbers[i - 2], numbers[i - 1], numbers[i], numbers[i + 1]);
  if (closed && numbers.length >= 4) total += dist(numbers[numbers.length - 2], numbers[numbers.length - 1], numbers[0], numbers[1]);
  return Number.isFinite(total) ? { length: total, width: box.width, height: box.height } : { length: Infinity, width: Infinity, height: Infinity };
}

/** Outline length of a shape element from its attributes. 0 for anything without an outline. */
export function outlineLength(tag: string, attrs: Readonly<Record<string, string>>): number {
  switch (tag) {
    case "path":
      return pathLength(attrs.d ?? "");
    case "polyline":
    case "polygon":
      return pointsLength(attrs.points ?? "", tag === "polygon");
    case "line":
      return dist(userUnits(attrs.x1), userUnits(attrs.y1), userUnits(attrs.x2), userUnits(attrs.y2));
    case "rect":
      return 2 * (Math.abs(userUnits(attrs.width)) + Math.abs(userUnits(attrs.height)));
    case "circle":
      return 2 * Math.PI * Math.abs(userUnits(attrs.r));
    case "ellipse":
      return 2 * Math.PI * Math.max(Math.abs(userUnits(attrs.rx)), Math.abs(userUnits(attrs.ry)));
    default:
      return 0;
  }
}
