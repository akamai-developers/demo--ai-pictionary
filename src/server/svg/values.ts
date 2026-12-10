/**
 * Attribute value checks for the SVG engine, one per `SvgAttrKind`.
 *
 * Each check returns the value to keep, or null to drop the attribute.
 * Presentation attributes are parsed as CSS by browsers, so the character
 * sets here leave out backslashes (CSS escapes), quotes, and parentheses
 * wherever a value has no use for them. The only function a value may
 * contain besides colors and transforms is `url(#id)`, a reference inside
 * the same drawing.
 */

import { SVG_FONT } from "@/shared/svg-schema";

/** A number with a digit after its dot: "60." is a number to the rasterizer and not to CSS. */
const NUM = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?`;
/**
 * Units that mean the same thing in the browser and in the rasterizer, in
 * lower case as the rasterizer wants them. `rem` and viewport units depend
 * on the page. `ex` is half an em to the rasterizer and the font's real
 * x-height to a browser.
 */
const UNIT = "(?:px|em|%|pt|pc|mm|cm|in)?";
const LENGTH_PARTS_RE = new RegExp(`^(${NUM})(${UNIT})$`);
/** A plain number or a percentage: all an opacity, a gradient offset, or a miter limit may be. */
const RATIO_RE = new RegExp(`^(${NUM})%?$`);
const NUMBER_RE = new RegExp(`^${NUM}$`);
const NUMBER_G = new RegExp(NUM, "g");

/**
 * The largest number a drawing may use, anywhere. The canvas is 400 units
 * across and no recorded drawing passes 524. A radius of 1e30 took the
 * rasterizer to 1.6 GB in three seconds, and curves a billion units long
 * cost the browser the same work every frame.
 */
export const MAX_NUMBER = 10_000;
/**
 * The most a number with each unit may be, so that no length passes
 * MAX_NUMBER user units: "10000in" is 960,000 of them, and one circle that
 * size aborted the rasterizer. `em` multiplies by a font size of up to
 * 1,000 and `%` by a viewBox of up to 10,000.
 */
const UNIT_MAX: Record<string, number> = {
  "": MAX_NUMBER,
  px: MAX_NUMBER,
  pt: MAX_NUMBER * 0.75,
  pc: MAX_NUMBER / 16,
  mm: MAX_NUMBER / (96 / 25.4),
  cm: MAX_NUMBER / (96 / 2.54),
  in: MAX_NUMBER / 96,
  em: 10,
  "%": 100,
};

function numberOk(text: string): boolean {
  // `<=` is false for NaN, so a number that does not parse fails too.
  return Math.abs(Number(text)) <= MAX_NUMBER;
}

function lengthOk(item: string): boolean {
  const match = LENGTH_PARTS_RE.exec(item);
  return match !== null && Math.abs(Number(match[1])) <= UNIT_MAX[match[2]];
}

/**
 * The words a few attributes may hold in place of a number. Everywhere
 * else a word is at best ignored by one renderer and not the other
 * (`inherit`, `auto`, a font-size keyword the two size differently), and
 * at worst a place to write a name.
 */
const LENGTH_WORDS: Record<string, readonly string[]> = {
  "stroke-dasharray": ["none"],
  "baseline-shift": ["baseline", "sub", "super"],
  "letter-spacing": ["normal"],
  "word-spacing": ["normal"],
};

/** Attributes that are a share of something: a plain number or a percentage, never a unit or a word. */
const RATIO_ATTRS = new Set(["opacity", "fill-opacity", "stroke-opacity", "stop-opacity", "offset"]);
/** The largest `stroke-miterlimit` kept: the default. */
const MAX_MITER = 4;
/** Lengths that cannot be negative. Below zero the rasterizer draws nothing and a browser falls back to what the parent set. */
const NOT_NEGATIVE = new Set(["stroke-width", "width", "height", "r", "rx", "ry", "fr", "font-size", "stroke-miterlimit", "textLength"]);

function wordOk(name: string, item: string): boolean {
  return Object.hasOwn(LENGTH_WORDS, name) && LENGTH_WORDS[name].includes(item);
}

/**
 * Words each keyword attribute may hold, in the spelling renderers expect.
 * Any other value drops the attribute. `inherit`, `initial`, and `unset`
 * are left out on purpose: the page's CSS and the rasterizer disagree about
 * what they resolve to, and the judge must see what the crowd sees.
 */
const KEYWORDS: Record<string, { words: readonly string[]; many?: number }> = {
  gradientUnits: { words: ["userSpaceOnUse", "objectBoundingBox"] },
  spreadMethod: { words: ["pad", "reflect", "repeat"] },
  clipPathUnits: { words: ["userSpaceOnUse", "objectBoundingBox"] },
  lengthAdjust: { words: ["spacing", "spacingAndGlyphs"] },
  "fill-rule": { words: ["nonzero", "evenodd"] },
  "clip-rule": { words: ["nonzero", "evenodd"] },
  "stroke-linecap": { words: ["butt", "round", "square"] },
  "stroke-linejoin": { words: ["miter", "round", "bevel"] },
  "font-weight": { words: ["normal", "bold", "bolder", "lighter"] },
  "font-style": { words: ["normal", "italic", "oblique"] },
  "font-variant": { words: ["normal", "small-caps"] },
  "font-stretch": {
    words: ["normal", "ultra-condensed", "extra-condensed", "condensed", "semi-condensed", "semi-expanded", "expanded", "extra-expanded", "ultra-expanded"],
  },
  "text-anchor": { words: ["start", "middle", "end"] },
  "dominant-baseline": {
    // Not text-top or text-bottom: the rasterizer ignores both.
    words: ["auto", "middle", "central", "hanging", "alphabetic", "ideographic", "mathematical", "text-before-edge", "text-after-edge"],
  },
  "alignment-baseline": {
    words: ["auto", "baseline", "before-edge", "text-before-edge", "middle", "central", "after-edge", "text-after-edge", "ideographic", "alphabetic", "hanging", "mathematical"],
  },
  "text-decoration": { words: ["none", "underline", "overline", "line-through"], many: 3 },
  "writing-mode": { words: ["horizontal-tb", "vertical-rl", "vertical-lr", "lr", "lr-tb", "rl", "rl-tb", "tb", "tb-rl"] },
  visibility: { words: ["visible", "hidden", "collapse"] },
  "paint-order": { words: ["normal", "fill", "stroke", "markers"], many: 3 },
  // Only `none`: a stroke that does not scale has dashes the engine cannot count, and the rasterizer ignores it anyway.
  "vector-effect": { words: ["none"] },
  "shape-rendering": { words: ["auto", "optimizeSpeed", "crispEdges", "geometricPrecision"] },
  "text-rendering": { words: ["auto", "optimizeSpeed", "optimizeLegibility", "geometricPrecision"] },
  "color-interpolation": { words: ["auto", "sRGB", "linearRGB"] },
};

/** The attributes `checkKeyword` knows. For the test that every keyword attribute in the schema is one of them. */
export const KEYWORD_ATTRS: readonly string[] = Object.keys(KEYWORDS);

const HEX_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const COLOR_FN_RE = /^(rgb|hsl)a?\(\s*([0-9a-z.,%\s+\-/]*)\)$/i;

/** The color names of SVG 1.1. The rasterizer knows these and no others; an unknown name is black there. */
const NAMED_COLORS = new Set(
  (
    "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue " +
    "chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey " +
    "darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray " +
    "darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen " +
    "fuchsia gainsboro ghostwhite gold goldenrod gray grey green greenyellow honeydew hotpink indianred indigo ivory khaki " +
    "lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen " +
    "lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime " +
    "limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue " +
    "mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive " +
    "olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum " +
    "powderblue purple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue " +
    "slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen"
  ).split(" "),
);

/** `url(#id)` with optional quotes, then optionally a fallback. */
const URL_REF_RE = /^url\(\s*(['"]?)#([^\s'"()\\]{1,128})\1\s*\)(?:\s+(.+))?$/i;

const TRANSFORM_RE = /^(?:\s*(?:matrix|translate|scale|rotate|skewX|skewY)\s*\(\s*[-+0-9.eE,\s]*\)\s*,?)+\s*$/;
const ASPECT_RE = /^(?:none|x(?:Min|Mid|Max)Y(?:Min|Mid|Max))(?:\s+(?:meet|slice))?$/;

const PATH_BAD_CHAR = /[^MmZzLlHhVvCcSsQqTtAa0-9eE.,+\-\s]/;
const POINTS_BAD_CHAR = /[^0-9eE.,+\-\s]/;
const PATH_COMMAND = /[MmZzLlHhVvCcSsQqTtAa]/;

const MONO_FAMILY_RE = /mono|courier|consolas|menlo|monaco|lucida console|code|terminal|typewriter/i;

/** C0 and C1 controls, lone surrogates, and the two XML non-characters. */
const BAD_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Removes characters that are invalid in XML 1.0 or invisible controls. Keeps tabs and newlines. */
export function stripBadChars(value: string): string {
  return value.replace(BAD_CHARS_RE, "");
}

/**
 * Characters that draw nothing: zero-width spaces and joiners, soft
 * hyphens, bidi controls, and other format characters, plus a few
 * invisible letters. In drawing text they could split a model's name so the
 * redactor misses it ("Q\u200Bwen") while it still reads whole on screen.
 */
const INVISIBLE_RE = /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u3164\uFFA0]/gu;

export function stripInvisible(value: string): string {
  return value.replace(INVISIBLE_RE, "");
}

/** Emoji and pictographs. The bundled fonts have no glyphs for them and resvg would draw boxes. */
const PICTOGRAPH_RE =
  /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200D\uFE0E\uFE0F\u20E3\u{E0020}-\u{E007F}]/gu;
const KEEP_SYMBOLS = new Set(["©", "®", "™"]);

/** Removes emoji and other pictographs, keeping ©, ®, and ™. Text drawn by resvg must use the bundled fonts' glyphs. */
export function stripPictographs(value: string): string {
  return value.replace(PICTOGRAPH_RE, (ch) => (KEEP_SYMBOLS.has(ch) ? ch : ""));
}

/** The normal form of every attribute value before its kind check: no bad characters, single spaces, trimmed. */
export function cleanValue(value: string): string {
  return stripBadChars(value).replace(/\s+/g, " ").trim();
}

/** One length for the attribute `name`: a bounded number with a unit both renderers read alike, or one of the attribute's own words. */
export function checkLength(name: string, value: string): string | null {
  if (wordOk(name, value)) return value;
  // A number from 1 (CSS takes nothing lower) to 4, the default. A higher limit lets a thin
  // stroke throw a corner across the whole canvas, which the paint budget could not see.
  if (name === "stroke-miterlimit") return NUMBER_RE.test(value) && Number(value) >= 1 && Number(value) <= MAX_MITER ? value : null;
  if (RATIO_ATTRS.has(name)) return RATIO_RE.test(value) && numberOk(value.replace("%", "")) ? value : null;
  if (!lengthOk(value)) return null;
  return NOT_NEGATIVE.has(name) && value.startsWith("-") ? null : value;
}

export function checkList(name: string, value: string): string | null {
  if (wordOk(name, value)) return value;
  const items = value.split(/[\s,]+/).filter(Boolean);
  if (items.length === 0 || items.length > 64) return null;
  return items.every(lengthOk) ? items.join(" ") : null;
}

/** One of the attribute's own words (up to three for the few that take a list), in its usual spelling. */
export function checkKeyword(name: string, value: string): string | null {
  const spec = Object.hasOwn(KEYWORDS, name) ? KEYWORDS[name] : undefined;
  if (!spec) return null;
  // Font weights are also numbers: 100 to 900 in the old scale, 1 to 1000 in the new.
  if (name === "font-weight" && /^\d{1,4}$/.test(value) && Number(value) >= 1 && Number(value) <= 1000) return value;
  const items = value.split(" ");
  if (items.length > (spec.many ?? 1)) return null;
  const out: string[] = [];
  for (const item of items) {
    const word = spec.words.find((candidate) => candidate.toLowerCase() === item.toLowerCase());
    // A word twice, or `none` or `normal` beside another, is no value at all to CSS: the page would
    // inherit and the rasterizer would not.
    if (!word || out.includes(word) || (items.length > 1 && (word === "none" || word === "normal"))) return null;
    out.push(word);
  }
  return out.join(" ");
}

const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));

/** "128", "50%": a color channel as 0 to `max`. */
function channel(text: string, max: number): number | null {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/.exec(text);
  if (!match) return null;
  const number = Number(match[1]);
  if (!Number.isFinite(number)) return null;
  return clamp(match[2] ? (number / 100) * max : number, max);
}

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const step = (((hue % 360) + 360) % 360) / 60;
  const x = chroma * (1 - Math.abs((step % 2) - 1));
  const [r, g, b] = step < 1 ? [chroma, x, 0] : step < 2 ? [x, chroma, 0] : step < 3 ? [0, chroma, x] : step < 4 ? [0, x, chroma] : step < 5 ? [x, 0, chroma] : [chroma, 0, x];
  const lift = lightness - chroma / 2;
  return [r + lift, g + lift, b + lift].map((part) => Math.round(clamp(part, 1) * 255)) as [number, number, number];
}

/**
 * `rgb()` and `hsl()` in any spelling CSS allows ("rgb(255 0 0 / 50%)",
 * "hsl(200deg 50% 50%)"), rewritten as `rgb(r,g,b)` or `rgba(r,g,b,a)`. The
 * rasterizer reads only that form. It paints anything else black, where a
 * browser paints what was meant, and a drawing could then show the crowd
 * one picture and the judge another.
 */
function colorFunction(value: string): string | null {
  const match = COLOR_FN_RE.exec(value);
  if (!match) return null;
  const parts = match[2].trim().split(/\s*[,/]\s*|\s+/).filter(Boolean);
  if (parts.length !== 3 && parts.length !== 4) return null;
  let rgb: [number, number, number];
  if (match[1].toLowerCase() === "rgb") {
    const channels = parts.slice(0, 3).map((part) => channel(part, 255));
    if (channels.some((part) => part === null)) return null;
    rgb = channels.map((part) => Math.round(part as number)) as [number, number, number];
  } else {
    const hue = /^([+-]?(?:\d+\.?\d*|\.\d+))(?:deg)?$/i.exec(parts[0]);
    const saturation = channel(parts[1].endsWith("%") ? parts[1] : `${parts[1]}%`, 1);
    const lightness = channel(parts[2].endsWith("%") ? parts[2] : `${parts[2]}%`, 1);
    // 320 digits is a number to the pattern and Infinity to Number.
    if (!hue || !Number.isFinite(Number(hue[1])) || saturation === null || lightness === null) return null;
    rgb = hslToRgb(Number(hue[1]), saturation, lightness);
  }
  if (parts.length === 3) return `rgb(${rgb.join(",")})`;
  const alpha = channel(parts[3], 1);
  if (alpha === null) return null;
  return `rgba(${rgb.join(",")},${Math.round(alpha * 1000) / 1000})`;
}

/**
 * A color both renderers read the same way: hex, an SVG 1.1 name,
 * `transparent`, `currentColor`, or `rgb()`/`hsl()` rewritten by
 * `colorFunction`. Anything else drops the attribute, so both fall back to
 * the same default.
 */
export function checkColor(value: string): string | null {
  if (HEX_RE.test(value)) return value;
  const lower = value.toLowerCase();
  if (lower === "currentcolor") return "currentColor";
  if (lower === "transparent" || NAMED_COLORS.has(lower)) return lower;
  // The one common name CSS added later.
  if (lower === "rebeccapurple") return "#663399";
  return colorFunction(value);
}

/** A color, or `none`. */
function checkPaintColor(value: string): string | null {
  return value.toLowerCase() === "none" ? "none" : checkColor(value);
}

/** Parses `url(#id)` and returns the referenced id and any fallback text. */
export function parseUrlRef(value: string): { id: string; fallback: string | undefined } | null {
  const match = URL_REF_RE.exec(value);
  if (!match) return null;
  return { id: match[2], fallback: match[3] };
}

/**
 * Maps the model's id to the opaque id of an element that has already
 * closed, or null. Pointing only backwards means references can never form
 * a cycle: a cycle of three masks crashed resvg.
 */
export type RefResolver = (id: string) => string | null;

/**
 * A paint value: a color, a keyword such as `none`, or a local reference
 * with an optional fallback. A reference `resolve` does not know paints
 * what a browser paints for a missing one: the fallback, or nothing.
 */
export function checkPaint(value: string, resolve: RefResolver): string | null {
  if (/^url\(/i.test(value)) {
    const ref = parseUrlRef(value);
    if (!ref) return null;
    const fallback = ref.fallback === undefined ? undefined : checkPaintColor(ref.fallback);
    if (fallback === null) return null;
    const opaque = resolve(ref.id);
    if (opaque === null) return fallback ?? "none";
    // The reference alone. With a fallback beside it, a gradient that has no stops paints the
    // fallback in the rasterizer and nothing in a browser.
    return `url(#${opaque})`;
  }
  return checkPaintColor(value);
}

/** `clip-path`: `none` or a reference `resolve` knows, nothing else. */
export function checkRef(value: string, resolve: RefResolver): string | null {
  if (value.toLowerCase() === "none") return "none";
  const ref = parseUrlRef(value);
  if (!ref || ref.fallback !== undefined) return null;
  const opaque = resolve(ref.id);
  return opaque === null ? null : `url(#${opaque})`;
}

export function checkTransform(value: string): string | null {
  if (value.length > 512 || !TRANSFORM_RE.test(value)) return null;
  return (value.match(NUMBER_G) ?? []).every(numberOk) ? value : null;
}

const TRANSFORM_ITEM = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;

/**
 * How much a transform can enlarge what it is applied to: an upper bound,
 * 1 for one that only moves or turns. The engine multiplies these down the
 * tree and refuses a total past its limit (`maxScale`).
 */
export function transformScale(value: string): number {
  let scale = 1;
  for (const [, name, body] of value.matchAll(TRANSFORM_ITEM)) {
    const numbers = (body.match(NUMBER_G) ?? []).map(Number);
    if (name === "scale" && numbers.length >= 1) {
      scale *= Math.max(Math.abs(numbers[0]), Math.abs(numbers[1] ?? numbers[0]));
    } else if (name === "matrix" && numbers.length >= 4) {
      // Never smaller than the largest stretch of the matrix.
      scale *= Math.hypot(numbers[0], numbers[1], numbers[2], numbers[3]);
    } else if ((name === "skewX" || name === "skewY") && numbers.length >= 1) {
      const slope = Math.abs(Math.tan((numbers[0] * Math.PI) / 180));
      scale *= 1 + (Number.isFinite(slope) ? slope : MAX_NUMBER);
    }
    if (!Number.isFinite(scale)) return Infinity;
  }
  return scale;
}

export function checkAspect(value: string): string | null {
  return ASPECT_RE.test(value) ? value : null;
}

/** The smallest side a viewBox may have. The canvas is 400 units, so this is a scale of 100: all that `maxScale` allows. */
export const MIN_VIEW_BOX = 4;

/**
 * Four numbers, written with single spaces. Width and height from
 * MIN_VIEW_BOX to MAX_NUMBER: a viewBox a thousandth of a unit wide is a
 * scale of a million by another name.
 */
export function checkViewBox(value: string): string | null {
  const parts = value.split(/[\s,]+/).filter(Boolean);
  if (parts.length !== 4 || !parts.every((part) => NUMBER_RE.test(part))) return null;
  const [x, y, w, h] = parts.map(Number);
  if (![x, y, w, h].every((part) => Math.abs(part) <= MAX_NUMBER) || w < MIN_VIEW_BOX || h < MIN_VIEW_BOX) return null;
  return `${x} ${y} ${w} ${h}`;
}

/** Any family list becomes one of the two bundled stacks. */
export function checkFont(value: string): string | null {
  if (!value) return null;
  return MONO_FAMILY_RE.test(value) ? SVG_FONT.mono : SVG_FONT.sans;
}

/**
 * Cuts data at the first character outside `bad`'s complement, the way
 * browsers stop drawing at the first error, then caps the length at a
 * boundary found by `boundary`.
 */
function cutData(value: string, bad: RegExp, max: number, boundary: RegExp): string | null {
  const badAt = value.search(bad);
  let data = badAt === -1 ? value : value.slice(0, badAt);
  // So does a number that ends on its dot ("100."), which the rasterizer reads and a browser may not.
  const dotAt = data.search(/\d\.(?!\d)/);
  if (dotAt !== -1) data = data.slice(0, dotAt + 1);
  // A number past MAX_NUMBER ends the data the same way a bad character does.
  for (const number of data.matchAll(NUMBER_G)) {
    if (!numberOk(number[0])) {
      data = data.slice(0, number.index);
      break;
    }
  }
  if (data.length > max) {
    let cut = max;
    while (cut > 0 && !boundary.test(data[cut])) cut--;
    data = data.slice(0, cut);
  }
  data = data.trim();
  return data ? data : null;
}

/** Path data. Over `max` characters it is cut before the last command that fits. */
export function checkPath(value: string, max: number): string | null {
  return cutData(value, PATH_BAD_CHAR, max, PATH_COMMAND);
}

/** Polygon and polyline points. Over `max` characters it is cut at a separator. */
export function checkPoints(value: string, max: number): string | null {
  return cutData(value, POINTS_BAD_CHAR, max, /[\s,]/);
}

/** `#id` only. Returns the id without the hash. */
export function parseHref(value: string): string | null {
  const match = /^#(\S{1,128})$/.exec(value);
  return match ? match[1] : null;
}

/** Parses a `style` attribute into lowercase property names and values. `!important` is ignored. */
export function parseStyle(style: string): Array<[string, string]> | null {
  // Comments and escapes can hide a url() from a simple scan. Drop the whole attribute.
  if (style.includes("/*") || style.includes("\\")) return null;
  const out: Array<[string, string]> = [];
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon === -1) continue;
    const name = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration
      .slice(colon + 1)
      .replace(/!\s*important\s*$/i, "")
      .trim();
    if (name && value) out.push([name, value]);
  }
  return out;
}
