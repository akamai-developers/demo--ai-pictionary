/**
 * What a drawing may contain. One table, two users:
 * - the server-side SVG engine (src/server/svg) enforces it on model output;
 * - the booth renderer turns ops into React elements with the `react` names.
 *
 * Model output is untrusted. Anything not listed here is dropped.
 */

/**
 * Elements a drawing may use. Anything else is dropped with its whole subtree.
 *
 * No `mask` and no `pattern`: a handful of characters of either can crash
 * resvg (reference cycles), ask it for gigabytes (a huge tile), or take
 * seconds in both resvg and the browser (nesting). None of 68 recorded
 * drawings from the 11 models used one, and the draw prompt does not allow
 * them. A fill that pointed at one paints nothing, as a missing reference does.
 */
export const SVG_TAGS = [
  "svg",
  "g",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "defs",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "use",
] as const;

export type SvgTag = (typeof SVG_TAGS)[number];

/**
 * Elements whose text content is kept. Text anywhere else is ignored. No
 * `title` or `desc`: nothing shows them, and they were a place to write a
 * name where no redaction looked at the whole of it.
 */
export const TEXT_TAGS: ReadonlySet<SvgTag> = new Set<SvgTag>(["text", "tspan"]);

/** Elements that put paint on the canvas by themselves. The first one is the "first stroke". */
export const SHAPE_TAGS: ReadonlySet<SvgTag> = new Set<SvgTag>([
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "text",
  "use",
]);

/** Elements that may carry `href`, and only as a `#id` reference. */
export const HREF_TAGS: ReadonlySet<SvgTag> = new Set<SvgTag>(["use", "linearGradient", "radialGradient"]);

/** Elements that render content off-canvas or clip it: clip paths and nested `<svg>`. Their number is capped. */
export const CONTAINER_LIMITED_TAGS: ReadonlySet<SvgTag> = new Set<SvgTag>(["clipPath", "svg"]);

/** What `fill` and `stroke` may point at with `url(#id)`. */
export const PAINT_SERVER_TAGS: ReadonlySet<SvgTag> = new Set<SvgTag>(["linearGradient", "radialGradient"]);

/**
 * Elements that may carry `stroke-dasharray`. Never a group or a `<use>`:
 * an inherited dash pattern would change the cost of shapes defined
 * elsewhere, and the engine counts each shape's dashes where it stands.
 */
export const DASH_TAGS: ReadonlySet<SvgTag> = new Set<SvgTag>(["path", "circle", "ellipse", "rect", "line", "polyline", "polygon"]);

/**
 * How an attribute value is checked:
 * - `length`     one number with an optional unit, or one keyword
 * - `list`       numbers or keywords separated by spaces or commas
 * - `path`       path data, cut at the first character that is not path syntax
 * - `points`     polygon and polyline points, cut the same way
 * - `transform`  matrix, translate, scale, rotate, skewX, skewY only
 * - `paint`      a color, `none`, or `url(#id)` to a gradient, with an optional fallback color
 * - `color`      a color
 * - `ref`        `none` or `url(#id)` to a clipPath
 * - `keyword`    one to four plain words
 * - `font`       any family list, normalized to one of the two stacks in SVG_FONT
 * - `viewBox`    four numbers, positive width and height
 * - `aspect`     a preserveAspectRatio value
 * - `id`         any short string; replaced by an opaque id per match and side
 * - `href`       `#id` only; rewritten like ids
 */
export type SvgAttrKind =
  | "length"
  | "list"
  | "path"
  | "points"
  | "transform"
  | "paint"
  | "color"
  | "ref"
  | "keyword"
  | "font"
  | "viewBox"
  | "aspect"
  | "id"
  | "href";

export interface SvgAttrSpec {
  /** Prop name for React (`stroke-width` is `strokeWidth`). */
  react: string;
  kind: SvgAttrKind;
  /** Also accepted as a declaration inside a `style` attribute. */
  css?: true;
}

/**
 * Allowed attributes by their SVG name. Ops always use these names.
 * `xlink:href` is renamed to `href`. `style` is not here: the engine turns
 * its declarations into the presentation attributes below. `class` is never
 * allowed, so model output cannot pick up the app's CSS classes.
 */
export const SVG_ATTRS = {
  // Identity and references
  id: { react: "id", kind: "id" },
  href: { react: "href", kind: "href" },

  // Geometry
  x: { react: "x", kind: "list" },
  y: { react: "y", kind: "list" },
  dx: { react: "dx", kind: "list" },
  dy: { react: "dy", kind: "list" },
  rotate: { react: "rotate", kind: "list" },
  x1: { react: "x1", kind: "length" },
  y1: { react: "y1", kind: "length" },
  x2: { react: "x2", kind: "length" },
  y2: { react: "y2", kind: "length" },
  cx: { react: "cx", kind: "length" },
  cy: { react: "cy", kind: "length" },
  r: { react: "r", kind: "length" },
  rx: { react: "rx", kind: "length" },
  ry: { react: "ry", kind: "length" },
  fx: { react: "fx", kind: "length" },
  fy: { react: "fy", kind: "length" },
  fr: { react: "fr", kind: "length" },
  width: { react: "width", kind: "length" },
  height: { react: "height", kind: "length" },
  d: { react: "d", kind: "path" },
  points: { react: "points", kind: "points" },
  offset: { react: "offset", kind: "length" },
  viewBox: { react: "viewBox", kind: "viewBox" },
  preserveAspectRatio: { react: "preserveAspectRatio", kind: "aspect" },
  transform: { react: "transform", kind: "transform" },
  gradientTransform: { react: "gradientTransform", kind: "transform" },
  gradientUnits: { react: "gradientUnits", kind: "keyword" },
  spreadMethod: { react: "spreadMethod", kind: "keyword" },
  clipPathUnits: { react: "clipPathUnits", kind: "keyword" },
  textLength: { react: "textLength", kind: "length" },
  lengthAdjust: { react: "lengthAdjust", kind: "keyword" },

  // Presentation. These are also CSS properties, so `style` may set them.
  fill: { react: "fill", kind: "paint", css: true },
  "fill-opacity": { react: "fillOpacity", kind: "length", css: true },
  "fill-rule": { react: "fillRule", kind: "keyword", css: true },
  stroke: { react: "stroke", kind: "paint", css: true },
  "stroke-width": { react: "strokeWidth", kind: "length", css: true },
  "stroke-linecap": { react: "strokeLinecap", kind: "keyword", css: true },
  "stroke-linejoin": { react: "strokeLinejoin", kind: "keyword", css: true },
  "stroke-miterlimit": { react: "strokeMiterlimit", kind: "length", css: true },
  "stroke-dasharray": { react: "strokeDasharray", kind: "list", css: true },
  "stroke-dashoffset": { react: "strokeDashoffset", kind: "length", css: true },
  "stroke-opacity": { react: "strokeOpacity", kind: "length", css: true },
  opacity: { react: "opacity", kind: "length", css: true },
  color: { react: "color", kind: "color", css: true },
  "stop-color": { react: "stopColor", kind: "color", css: true },
  "stop-opacity": { react: "stopOpacity", kind: "length", css: true },
  "clip-path": { react: "clipPath", kind: "ref", css: true },
  "clip-rule": { react: "clipRule", kind: "keyword", css: true },
  "font-family": { react: "fontFamily", kind: "font", css: true },
  "font-size": { react: "fontSize", kind: "length", css: true },
  "font-weight": { react: "fontWeight", kind: "keyword", css: true },
  "font-style": { react: "fontStyle", kind: "keyword", css: true },
  "font-variant": { react: "fontVariant", kind: "keyword", css: true },
  "font-stretch": { react: "fontStretch", kind: "keyword", css: true },
  "letter-spacing": { react: "letterSpacing", kind: "length", css: true },
  "word-spacing": { react: "wordSpacing", kind: "length", css: true },
  "text-anchor": { react: "textAnchor", kind: "keyword", css: true },
  "dominant-baseline": { react: "dominantBaseline", kind: "keyword", css: true },
  "alignment-baseline": { react: "alignmentBaseline", kind: "keyword", css: true },
  "baseline-shift": { react: "baselineShift", kind: "length", css: true },
  "text-decoration": { react: "textDecoration", kind: "keyword", css: true },
  "writing-mode": { react: "writingMode", kind: "keyword", css: true },
  visibility: { react: "visibility", kind: "keyword", css: true },
  "paint-order": { react: "paintOrder", kind: "keyword", css: true },
  "vector-effect": { react: "vectorEffect", kind: "keyword", css: true },
  "shape-rendering": { react: "shapeRendering", kind: "keyword", css: true },
  "text-rendering": { react: "textRendering", kind: "keyword", css: true },
  "color-interpolation": { react: "colorInterpolation", kind: "keyword", css: true },
} as const satisfies Record<string, SvgAttrSpec>;

export type SvgAttrName = keyof typeof SVG_ATTRS;

/**
 * The two font stacks a drawing can use. The engine rewrites every
 * `font-family` to one of these: monospace-looking families become `mono`,
 * everything else `sans`. The rasterizer bundles both fonts, and resvg
 * resolves the first name in the list. In the browser, the booth maps them
 * to the app's own fonts with CSS:
 *
 *   [font-family^="Instrument Sans"] { font-family: var(--font-display) }
 *   [font-family^="JetBrains Mono"] { font-family: var(--font-mono) }
 */
export const SVG_FONT = {
  sans: "Instrument Sans, sans-serif",
  mono: "JetBrains Mono, monospace",
} as const;

/** The square every drawing is shown in, in user units. */
export const SVG_CANVAS = 400;

const TAG_BY_LOWER = new Map<string, SvgTag>(SVG_TAGS.map((tag) => [tag.toLowerCase(), tag]));
const ATTR_BY_LOWER = new Map<string, SvgAttrName>(
  (Object.keys(SVG_ATTRS) as SvgAttrName[]).map((name) => [name.toLowerCase(), name]),
);

/** Case-insensitive lookup: `lineargradient` and `linearGradient` are the same tag. */
export function canonicalTag(name: string): SvgTag | undefined {
  return TAG_BY_LOWER.get(name.toLowerCase());
}

/** Case-insensitive lookup: `viewbox` is `viewBox`. */
export function canonicalAttr(name: string): SvgAttrName | undefined {
  return ATTR_BY_LOWER.get(name.toLowerCase());
}

export function isSvgTag(name: string): name is SvgTag {
  return TAG_BY_LOWER.get(name.toLowerCase()) === name;
}

export function isSvgAttr(name: string): name is SvgAttrName {
  return Object.hasOwn(SVG_ATTRS, name);
}
