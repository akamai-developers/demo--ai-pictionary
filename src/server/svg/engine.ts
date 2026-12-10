/**
 * The SVG engine. Model output is untrusted text that arrives in pieces.
 * `SvgStream` takes those pieces and returns sanitized drawing ops.
 *
 *   content deltas -> scanner -> htmlparser2 (XML mode) -> allowlist -> ops
 *
 * - The scanner skips everything before the first `<svg`: prose, markdown
 *   fences, `<think>` blocks. A root that closes with nothing in it (prose
 *   that mentions `<svg></svg>`) is a false start, and scanning resumes.
 * - Elements not in src/shared/svg-schema.ts are dropped with everything
 *   inside them. Attributes are checked by kind (./values.ts). `style`
 *   declarations become presentation attributes.
 * - Every `id` and `#id` reference becomes an opaque id built from the
 *   prefix, so two drawings can share one DOM. A reference may only point
 *   at an element that has already closed (`url()` to a gradient or a
 *   clipPath, `href` to anything), so references can never form a cycle.
 * - Work is bounded as well as size: `<use>` copies and clips count toward
 *   the render weight, clips cannot nest, each shape's dashes are counted
 *   from its outline length, and path data drawn is capped, copies counted.
 *   So are see-through groups and nested `<svg>` (each is an extra layer to
 *   paint), text, how far transforms may enlarge anything in total, and
 *   how much canvas the shapes paint between them (./paint.ts).
 * - An id belongs to the first element that claims it. A second element
 *   with the same id loses the attribute: renderers disagree on which one a
 *   reference means, and a rasterizer that picks the last can be walked
 *   into a loop.
 * - A `<text>` element is held until it closes, so a name split across its
 *   tspans is redacted too.
 * - The root op is held back until the first child arrives, so a false
 *   start emits nothing.
 * - Limits come from SVG_LIMITS in config/arena.ts. Past the element or
 *   character cap the drawing is closed with what it has.
 *
 * The same ops feed the booth renderer and `serializeOps`, which builds the
 * clean SVG string that is rasterized, stored, and shared.
 */

import { Parser } from "htmlparser2";
import { SVG_LIMITS, type SvgLimits } from "@config/arena";
import { COLORS } from "@config/brand";
import type { SvgOp } from "@/shared/protocol";
import {
  CONTAINER_LIMITED_TAGS,
  DASH_TAGS,
  HREF_TAGS,
  PAINT_SERVER_TAGS,
  SHAPE_TAGS,
  SVG_ATTRS,
  SVG_CANVAS,
  SVG_FONT,
  TEXT_TAGS,
  canonicalAttr,
  canonicalTag,
  type SvgAttrName,
  type SvgTag,
} from "@/shared/svg-schema";
import { dashCount, dashPeriod, dashesPerPeriod, outlineLength, userUnits } from "./outline";
import { LAYER_CANVASES, canvases, fillArea, glyphSize, looseStrokeArea, shapeSize, strokeArea, units, viewDiagonal, type View } from "./paint";
import { REDACTED_TEXT, redactText } from "./redact";
import { serializeOps } from "./serialize";
import * as V from "./values";

export interface SvgStreamOptions {
  /**
   * Start of every opaque id, unique per match and side, for example
   * `m7k2-a`. Letters, digits, `-` and `_`; anything else is removed.
   */
  idPrefix: string;
  limits?: Partial<SvgLimits>;
  /** Text that matches is replaced with "???". Build it with `blindRedactor()`. */
  redact?: RegExp;
}

export interface SvgStats {
  /** Characters of model output read so far. */
  chars: number;
  /** Elements kept, the root included. */
  elements: number;
  /** Kept elements that paint on the canvas (not inside defs, a clipPath, or a gradient). */
  shapes: number;
  /** Elements dropped, counting each dropped subtree once. */
  droppedElements: number;
  droppedAttrs: number;
  /** The cap that ended the drawing early, if any. */
  limit: "chars" | "elements" | null;
  /** What the kept shapes can paint between them, in canvases (./paint.ts). */
  paint: number;
}

interface OpenNode {
  node: number;
  tag: SvgTag;
  depth: number;
  /** Elements this node expands to, `<use>` references included. Final once closed. */
  weight: number;
  /** Inside defs, a clipPath, or a gradient: does not paint by itself. */
  hidden: boolean;
  /** Inside a clipPath: clip content, where clips are not allowed. */
  inClip: boolean;
  /** Clips applied in this subtree, `<use>` copies counted. Final once closed. */
  clips: number;
  /** Dashes drawn in this subtree, `<use>` copies counted. Final once closed. */
  dashes: number;
  /** Path and points data drawn in this subtree, `<use>` copies counted. Final once closed. */
  pathData: number;
  /** Extra layers this subtree paints through: see-through groups and nested `<svg>`, copies counted. Final once closed. */
  layers: number;
  /** Text characters in this subtree, `<use>` copies counted. Final once closed. */
  text: number;
  /** How much everything above and including this element enlarges it, the root's viewBox included. */
  scale: number;
  /** This element's own transform, as a factor. */
  ownScale: number;
  /** The most any closed child enlarges its content, as a factor on top of this element. */
  childScale: number;
  /** The stroke width that applies here, this element's own or the nearest one above it, in user units. */
  strokeWidth: number;
  /** This element's own `stroke-width`, or null when it has none. */
  ownStroke: number | null;
  /** Fill is `none` here, by this element or the nearest one above that says. */
  fillNone: boolean;
  /** This element's own `fill`: true for a paint, false for `none`, null when it has none. */
  ownFill: boolean | null;
  /** Painted through a layer: this element or one above it is see-through or clipped. */
  inLayer: boolean;
  /** The font size that applies here, in user units. */
  fontSize: number;
  /** What this subtree paints, `<use>` copies counted, in this element's user units squared. See `Paint`. */
  paint: Paint;
  /** The model's `id`, if the element had one. */
  sourceId: string | null;
  /** Text not yet emitted. Held until a child opens or the node closes, so redaction sees whole words. */
  pendingText: string;
  /** Text characters taken so far, emitted or pending. */
  textChars: number;
}

/**
 * What a subtree paints, as area in user units squared. Fill and stroke
 * width are inherited, so a shape that sets neither is not settled until an
 * element above it does, or until it is copied somewhere by a `<use>`: its
 * part is kept apart until then.
 */
interface Paint {
  /** Area that is settled. */
  fixed: number;
  /** Boxes of the shapes whose fill comes from above: painted unless that turns out to be `none`. */
  fill: number;
  /** Outline lengths of the shapes whose stroke width comes from above. */
  outline: number;
  /** How many shapes those are, weighted like the rest by how much they are enlarged. */
  joins: number;
  /** Shapes in all, `<use>` copies counted. No shape paints more than a canvas or a layer, whatever its size. */
  shapes: number;
}

const noPaint = (): Paint => ({ fixed: 0, fill: 0, outline: 0, joins: 0, shapes: 0 });

/** 0 times anything is 0 here, infinity included: a scale of zero paints nothing. */
const times = (value: number, factor: number): number => (value === 0 || factor === 0 ? 0 : value * factor);

interface IdEntry {
  opaque: string;
  /** An accepted element with this id has been opened. */
  defined: boolean;
  /** More than one element claimed this id. `href` to it is refused. */
  duplicate: boolean;
  /** Weight of the defining element once it has closed. References may only point at closed elements. */
  weight: number | null;
  /** The defining element's tag, once one has opened. */
  tag: SvgTag | null;
  /** Clips, dashes, path data, layers, and text in the defining element's subtree, once it has closed. */
  clips: number;
  dashes: number;
  pathData: number;
  layers: number;
  text: number;
  /** The most the defining element enlarges anything inside it, its own transform included. */
  scale: number;
  /** What the defining element's subtree paints, in its parent's units, once it has closed. */
  paint: Paint;
  /** A clipPath in `objectBoundingBox` units. Not applied: its size is whatever it is applied to. */
  boxUnits: boolean;
}

const NON_RENDERING: ReadonlySet<SvgTag> = new Set<SvgTag>(["defs", "clipPath", "linearGradient", "radialGradient"]);

const CLIP_TAGS: ReadonlySet<SvgTag> = new Set<SvgTag>(["clipPath"]);

/**
 * Root attributes that are not passed on. The bay and the rasterizer size
 * the canvas. A dash pattern on the root would be inherited by every shape
 * without the engine counting one dash. (`display` is not an attribute a
 * drawing may use at all: the page's stylesheet sets it for every `<svg>`,
 * and a hidden gradient still paints in the rasterizer.)
 */
const ROOT_DROPPED = new Set(["width", "height", "x", "y", "transform", "viewBox", "stroke-dasharray", "vector-effect"]);

/** Nested `<svg>` attributes that are dropped: `viewBox` scales by any factor. */
const NESTED_SVG_DROPPED = ["viewBox", "preserveAspectRatio"] as const;

/** Elements that paint their content into a layer of its own when they are see-through. */
const LAYER_TAGS: ReadonlySet<SvgTag> = new Set<SvgTag>(["g", "use", "svg"]);

/** Geometry the dash count reads. With a unit on any of them the count is a guess. */
const DASH_GEOMETRY = ["x1", "y1", "x2", "y2", "width", "height", "r", "rx", "ry"] as const;
const PLAIN_NUMBERS_RE = /^(?:[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?:px)?(?:[\s,]+|$))+$/i;
/**
 * Absolute font sizes only, as numbers. `em` and `%` multiply down the
 * tree, and every `em` length with them. A keyword such as `large` is a
 * fixed size to a browser and a step up from the parent to the rasterizer.
 */
const FONT_SIZE_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|pt|pc|mm|cm|in)?$/;
const MAX_FONT_SIZE = 1_000;

const NUMBER_PX_RE = /^\s*(\d+\.?\d*|\.\d+)(?:px)?\s*$/;

function cleanPrefix(prefix: string): string {
  const clean = prefix.replace(/[^A-Za-z0-9_-]/g, "");
  return /^[A-Za-z]/.test(clean) ? clean : `d${clean}`;
}

/** A viewBox from numeric width and height on the root, when the model gave no viewBox. */
function viewBoxFromSize(width: string | undefined, height: string | undefined): string | null {
  const w = width === undefined ? null : NUMBER_PX_RE.exec(width);
  const h = height === undefined ? null : NUMBER_PX_RE.exec(height);
  if (!w || !h) return null;
  const [wn, hn] = [Number(w[1]), Number(h[1])];
  // The same bounds as a viewBox the model wrote. A 320-digit width is Infinity.
  return wn >= V.MIN_VIEW_BOX && hn >= V.MIN_VIEW_BOX && wn <= V.MAX_NUMBER && hn <= V.MAX_NUMBER ? `0 0 ${wn} ${hn}` : null;
}

export class SvgStream {
  readonly stats: SvgStats = { chars: 0, elements: 0, shapes: 0, droppedElements: 0, droppedAttrs: 0, limit: null, paint: 0 };

  private readonly prefix: string;
  private readonly limits: SvgLimits;
  private readonly redact: RegExp | undefined;

  private state: "scan" | "parse" | "done" = "scan";
  private scanTail = "";
  private inThink = false;

  private parser: Parser | null = null;
  /** Characters written to the current parser before the chunk being written. */
  private parserFed = 0;
  /** Set when a false-start root closes: where in the parser's input to resume scanning. */
  private restartAt: number | null = null;
  /** Ignore callbacks from a parser that has been stopped mid-write. */
  private parserStopped = false;

  private stack: OpenNode[] = [];
  /** Above zero while inside a dropped element. */
  private skipDepth = 0;
  /** The root's open op, held until its first child is accepted. */
  private pendingRoot: SvgOp | null = null;
  private rootEmitted = false;
  private nextNode = 0;
  private ids = new Map<string, IdEntry>();
  /** The same entries by opaque id. */
  private byOpaque = new Map<string, IdEntry>();
  private nextId = 0;
  private uses = 0;
  private containers = 0;
  private renderWeight = 0;
  private clipRefs = 0;
  private dashes = 0;
  private pathData = 0;
  private layers = 0;
  private text = 0;
  /** Canvases painted so far. */
  private paint = 0;
  /** The root's viewBox. */
  private view: View = { width: SVG_CANVAS, height: SVG_CANVAS };
  /**
   * A `<text>` element's ops, held until it closes so the redactor sees its
   * whole text. `raw` is each text op's text as it was before redaction.
   */
  private heldText: { node: number; ops: SvgOp[]; raw: string[] } | null = null;

  private readonly all: SvgOp[] = [];
  private out: SvgOp[] = [];

  constructor(options: SvgStreamOptions) {
    this.prefix = cleanPrefix(options.idPrefix);
    this.limits = { ...SVG_LIMITS, ...options.limits };
    this.redact = options.redact;
  }

  /** True once the drawing is closed: the root ended, a cap was hit, or `finish()` ran. */
  get done(): boolean {
    return this.state === "done";
  }

  /** True when there is something to show: a root with at least one shape that paints. */
  get hasDrawing(): boolean {
    return this.rootEmitted && this.stats.shapes > 0;
  }

  /** Every op emitted so far, in order. */
  get ops(): readonly SvgOp[] {
    return this.all;
  }

  /** Feeds one piece of model output. Returns the ops it produced, possibly none. */
  push(chunk: string): SvgOp[] {
    this.out = [];
    if (this.state === "done" || !chunk) return this.out;
    const room = this.limits.maxChars - this.stats.chars;
    const over = chunk.length > room;
    const piece = over ? chunk.slice(0, room) : chunk;
    this.stats.chars += piece.length;
    if (this.state === "scan") this.scan(piece);
    else {
      const rest = this.feed(piece);
      if (rest !== null) this.scan(rest);
    }
    if (over && !this.done) {
      this.stats.limit = "chars";
      this.closeAll();
    }
    return this.out;
  }

  /** Ends the stream: closes every open element. Safe to call more than once. */
  finish(): SvgOp[] {
    this.out = [];
    if (this.state !== "done") this.closeAll();
    return this.out;
  }

  /** The clean SVG built from the ops so far, closed. Empty string when there is no drawing yet. */
  toSvg(): string {
    return serializeOps(this.all);
  }

  // Scanning: find the start of the drawing.

  /**
   * Looks for the root and starts the parser there. After a false start the
   * parser hands back the rest of the input and the loop continues, so any
   * number of false starts costs no stack.
   */
  private scan(input: string): void {
    let text = this.scanTail + input;
    this.scanTail = "";
    for (;;) {
      if (this.inThink) {
        const end = text.search(/<\/think>/i);
        if (end === -1) {
          this.scanTail = text.slice(-8);
          return;
        }
        text = text.slice(end + "</think>".length);
        this.inThink = false;
        continue;
      }
      const found = /<svg[\s/>]|<think>/i.exec(text);
      if (!found) {
        // Keep enough to finish a tag split across two chunks.
        this.scanTail = text.slice(-8);
        return;
      }
      if (found[0].toLowerCase() === "<think>") {
        this.inThink = true;
        text = text.slice(found.index + found[0].length);
        continue;
      }
      this.startParser();
      const rest = this.feed(text.slice(found.index));
      if (rest === null) return;
      text = rest;
    }
  }

  private startParser(): void {
    this.parser = new Parser(
      {
        onopentag: (name, attribs) => this.onOpen(name, attribs),
        onclosetag: () => this.onClose(),
        ontext: (text) => this.onText(text),
      },
      { xmlMode: true, decodeEntities: true },
    );
    this.parserFed = 0;
    this.parserStopped = false;
    this.state = "parse";
  }

  private stopParser(): void {
    this.parserStopped = true;
    this.parser?.pause();
    this.parser = null;
  }

  /** Writes to the parser. After a false start, returns the input left to scan; otherwise null. */
  private feed(text: string): string | null {
    const parser = this.parser;
    if (!parser) return null;
    const start = this.parserFed;
    this.parserFed += text.length;
    parser.write(text);
    if (this.restartAt === null) return null;
    const rest = text.slice(Math.max(0, this.restartAt - start));
    this.restartAt = null;
    this.resetDrawing();
    return rest;
  }

  /** Back to scanning after a false start. Nothing was emitted, so there is nothing to undo. */
  private resetDrawing(): void {
    this.state = "scan";
    this.stack = [];
    this.skipDepth = 0;
    this.pendingRoot = null;
    this.nextNode = 0;
    this.ids.clear();
    this.byOpaque.clear();
    this.nextId = 0;
    this.uses = 0;
    this.containers = 0;
    this.renderWeight = 0;
    this.clipRefs = 0;
    this.dashes = 0;
    this.pathData = 0;
    this.layers = 0;
    this.text = 0;
    this.paint = 0;
    this.heldText = null;
    this.stats.paint = 0;
    this.stats.elements = 0;
    this.stats.shapes = 0;
  }

  // Parser callbacks.

  private onOpen(name: string, attribs: Record<string, string>): void {
    if (this.parserStopped) return;
    if (this.skipDepth > 0) {
      this.skipDepth++;
      return;
    }
    const parent = this.stack.at(-1);
    if (!parent) {
      this.openRoot(attribs);
      return;
    }
    this.flushText(parent);

    const tag = canonicalTag(name);
    if (!tag || parent.depth + 1 >= this.limits.maxDepth) return this.drop();
    if (CONTAINER_LIMITED_TAGS.has(tag) && this.containers >= this.limits.maxContainers) return this.drop();
    if (tag === "use" && this.uses >= this.limits.maxUses) return this.drop();
    if (this.stats.elements >= this.limits.maxElements) {
      this.stats.limit = "elements";
      this.closeAll();
      return;
    }

    const { attrs, sourceId, refWeight, refEntry } = this.sanitizeAttrs(tag, attribs);
    if (tag === "use" && !refEntry) return this.drop();
    const inClip = parent.inClip || tag === "clipPath";
    const copied = tag === "use" && refEntry ? refEntry : null;
    if (tag === "svg") for (const name of NESTED_SVG_DROPPED) delete attrs[name];

    // Transforms multiply down the tree. Past the limit this one is dropped, and a copy that would
    // carry its content past it is not made: a total near a billion aborts the rasterizer.
    let ownScale = attrs.transform === undefined ? 1 : V.transformScale(attrs.transform);
    if (!(parent.scale * ownScale <= this.limits.maxScale)) {
      this.dropAttr(attrs, "transform");
      ownScale = 1;
    }
    if (copied && !(parent.scale * ownScale * Math.max(1, copied.scale) <= this.limits.maxScale)) return this.drop();

    // A see-through group and a nested `<svg>` are each painted into a layer of their own first.
    const copiedLayers = copied?.layers ?? 0;
    if (copiedLayers > 0 && this.layers + copiedLayers > this.limits.maxLayers) return this.drop();
    let ownLayer = tag === "svg" || (LAYER_TAGS.has(tag) && attrs.opacity !== undefined && Number(attrs.opacity) !== 1) ? 1 : 0;
    if (ownLayer && this.layers + copiedLayers + 1 > this.limits.maxLayers) {
      if (tag === "svg") return this.drop();
      this.dropAttr(attrs, "opacity");
      ownLayer = 0;
    }
    const layers = ownLayer + copiedLayers;
    const copiedText = copied?.text ?? 0;
    if (copiedText > 0 && this.text + copiedText > this.limits.maxTextTotal) return this.drop();

    // A copy brings its clips and dashes along. Clip content may not clip: each level would multiply the work.
    if (copied && copied.clips > 0 && (inClip || this.clipRefs + copied.clips > this.limits.maxClipRefs)) return this.drop();
    if (copied && this.dashes + copied.dashes > this.limits.maxDashes) return this.drop();

    // A clip draws its clipPath's content once more, here, with whatever enlarges this element.
    // One in `objectBoundingBox` units is as large as the thing it is applied to, which this code
    // cannot know when the element opens: it is not applied, and the content shows unclipped.
    let clip = this.clipTarget(attrs["clip-path"]);
    if (clip?.boxUnits) clip = this.dropAttr(attrs, "clip-path");
    if (clip && (inClip || this.clipRefs + (copied?.clips ?? 0) + 1 > this.limits.maxClipRefs)) clip = this.dropAttr(attrs, "clip-path");
    if (clip && !(parent.scale * ownScale * Math.max(1, clip.scale) <= this.limits.maxScale)) clip = this.dropAttr(attrs, "clip-path");
    if (clip && this.renderWeight + 1 + refWeight + (clip.weight ?? 0) > this.limits.maxRenderWeight) clip = this.dropAttr(attrs, "clip-path");
    const weight = 1 + refWeight + (clip?.weight ?? 0);
    if (this.renderWeight + weight > this.limits.maxRenderWeight) return this.drop();
    const pathData = (attrs.d?.length ?? 0) + (attrs.points?.length ?? 0) + (copied?.pathData ?? 0);
    if (this.pathData + pathData > this.limits.maxPathData) return this.drop();
    const dashes = this.countDashes(tag, attrs) + (copied?.dashes ?? 0);

    // What this element paints. Past the budget it is dropped, and so is a clip that would cost that much.
    const hidden = parent.hidden || NON_RENDERING.has(tag);
    const ownStroke = attrs["stroke-width"] === undefined ? null : units(attrs["stroke-width"], viewDiagonal(this.view));
    const strokeWidth = ownStroke ?? parent.strokeWidth;
    const ownFill = attrs.fill === undefined ? null : attrs.fill !== "none";
    const fillNone = ownFill === null ? parent.fillNone : !ownFill;
    const seeThrough = attrs.opacity !== undefined && Number(attrs.opacity) !== 1;
    let inLayer = parent.inLayer || ownLayer > 0 || seeThrough || clip !== null;
    const fontSize = attrs["font-size"] === undefined ? parent.fontSize : units(attrs["font-size"], 0);
    const scale = parent.scale * ownScale;
    const paint = noPaint();
    let cost = 0;
    const size = copied ? null : shapeSize(tag, attrs, this.view);
    if (size) {
      paint.shapes = 1;
      // Clip content is its geometry: filled whatever `fill` says, and never stroked.
      const filled = fillArea(tag, size);
      if (inClip) paint.fixed = filled;
      else {
        if (ownFill === null) paint.fill = filled;
        else if (ownFill) paint.fixed = filled;
        if (ownStroke === null) {
          paint.outline = size.outline;
          paint.joins = 1;
        } else paint.fixed += strokeArea(size, ownStroke);
      }
      const most = inLayer ? LAYER_CANVASES : 1;
      cost = canvases(inClip || !fillNone ? filled : 0, scale, most) + (inClip ? 0 : canvases(strokeArea(size, strokeWidth), scale, most));
    } else if (copied) {
      Object.assign(paint, copied.paint);
      const most = (inLayer || copied.layers > 0 || copied.clips > 0 ? LAYER_CANVASES : 1) * 2 * copied.paint.shapes;
      const area = copied.paint.fixed + (fillNone ? 0 : copied.paint.fill) + looseStrokeArea(copied.paint.outline, copied.paint.joins, strokeWidth);
      cost = canvases(area, scale, most);
      // Text in the copy that sets no font size takes the one that applies here. Which text that is
      // was not kept, so all of it is counted once more at this size, with the most the copy enlarges.
      if (copied.text > 0) {
        const glyph = glyphSize(fontSize);
        const each = (fillNone ? 0 : fillArea("text", glyph)) + strokeArea(glyph, strokeWidth);
        cost += canvases(each * copied.text, scale * Math.max(1, copied.scale), most);
      }
    }
    if (clip) {
      // The clip's own shapes are painted once more, as a mask the size of the layer.
      const mask = canvases(clip.paint.fixed + clip.paint.fill, scale, LAYER_CANVASES * clip.paint.shapes);
      if (!hidden && this.paint + cost + mask > this.limits.maxPaint) {
        clip = this.dropAttr(attrs, "clip-path");
        inLayer = parent.inLayer || ownLayer > 0 || seeThrough;
      } else cost += mask;
    }
    if (!hidden && this.paint + cost > this.limits.maxPaint) return this.drop();
    if (!hidden) {
      this.paint += cost;
      this.stats.paint = Math.round(this.paint * 100) / 100;
    }
    // Counted now: the paint budget may have just taken the clip away.
    const clipsNow = (clip ? 1 : 0) + (copied?.clips ?? 0);
    const weightNow = 1 + refWeight + (clip?.weight ?? 0);

    if (this.pendingRoot) {
      this.emit(this.pendingRoot);
      this.pendingRoot = null;
      this.rootEmitted = true;
    }
    const node: OpenNode = {
      node: this.nextNode++,
      tag,
      depth: parent.depth + 1,
      weight: weightNow,
      hidden,
      inClip,
      clips: clipsNow,
      dashes,
      pathData,
      layers,
      text: copiedText,
      scale,
      ownScale,
      childScale: copied ? Math.max(1, copied.scale) : 1,
      strokeWidth,
      ownStroke,
      fillNone,
      ownFill,
      inLayer,
      fontSize,
      paint,
      sourceId,
      pendingText: "",
      textChars: 0,
    };
    this.renderWeight += weightNow;
    this.clipRefs += clipsNow;
    this.dashes += dashes;
    this.pathData += pathData;
    this.layers += layers;
    this.text += copiedText;
    this.stats.elements++;
    if (SHAPE_TAGS.has(tag) && !node.hidden) this.stats.shapes++;
    if (CONTAINER_LIMITED_TAGS.has(tag)) this.containers++;
    if (tag === "use") this.uses++;
    if (sourceId !== null) {
      const entry = this.ids.get(sourceId);
      if (entry) {
        if (entry.defined) entry.duplicate = true;
        else if (tag === "clipPath") entry.boxUnits = attrs.clipPathUnits === "objectBoundingBox";
        entry.defined = true;
        entry.tag ??= tag;
      }
    }
    this.stack.push(node);
    if (tag === "text" && !this.heldText) this.heldText = { node: node.node, ops: [], raw: [] };
    this.emit({ kind: "open", node: node.node, parent: parent.node, tag, attrs });
  }

  /** The clipPath a `clip-path` value points at, or null for `none` or no value. */
  private clipTarget(value: string | undefined): IdEntry | null {
    const match = value === undefined ? null : /^url\(#([^)]+)\)$/.exec(value);
    return match ? (this.byOpaque.get(match[1]) ?? null) : null;
  }

  private dropAttr(attrs: Record<string, string>, name: string): null {
    delete attrs[name];
    this.stats.droppedAttrs++;
    return null;
  }

  /**
   * Dashes this element's own `stroke-dasharray` makes. Over the per-shape or
   * the drawing's budget, on an element that is not a shape, or where the
   * count cannot be trusted, the dash pattern is dropped and the stroke is
   * solid. The count is in the shape's own units, so it holds only when the
   * pattern and the geometry are plain numbers: "1em" is 16 units to this
   * code and whatever `font-size` says to a renderer, and a percentage is a
   * share of a viewBox the drawing chose. A stroke that does not scale with
   * its transform has dashes in screen units, which the count cannot see.
   */
  private countDashes(tag: SvgTag, attrs: Record<string, string>): number {
    const pattern = attrs["stroke-dasharray"];
    if (pattern === undefined) return 0;
    if (pattern.toLowerCase() === "none") return 0;
    const effect = attrs["vector-effect"];
    if (!DASH_TAGS.has(tag) || (effect !== undefined && effect !== "none")) return this.dropAttr(attrs, "stroke-dasharray") ?? 0;
    if (!PLAIN_NUMBERS_RE.test(pattern) || DASH_GEOMETRY.some((name) => attrs[name] !== undefined && !PLAIN_NUMBERS_RE.test(attrs[name]))) {
      return this.dropAttr(attrs, "stroke-dasharray") ?? 0;
    }
    const period = dashPeriod(pattern);
    if (period === null) return 0;
    const count = dashCount(outlineLength(tag, attrs), period) * dashesPerPeriod(pattern);
    if (!(count <= this.limits.maxDashesPerShape) || this.dashes + count > this.limits.maxDashes) {
      return this.dropAttr(attrs, "stroke-dasharray") ?? 0;
    }
    return count;
  }

  private openRoot(attribs: Record<string, string>): void {
    // The scanner starts the parser at `<svg`, so the first element is the root.
    const { attrs, sourceId } = this.sanitizeAttrs("svg", attribs);
    const viewBox =
      attrs.viewBox ?? viewBoxFromSize(attribs.width, attribs.height) ?? `0 0 ${SVG_CANVAS} ${SVG_CANVAS}`;
    const rootAttrs: Record<string, string> = { viewBox };
    for (const [name, value] of Object.entries(attrs)) {
      if (!ROOT_DROPPED.has(name)) rootAttrs[name] = value;
    }
    // Pin what the page around the drawing could otherwise change: currentColor
    // would pick up the booth's light text color, and text size would follow
    // the booth's rem scale.
    rootAttrs.color ??= COLORS.ink;
    rootAttrs["font-family"] ??= SVG_FONT.sans;
    rootAttrs["font-size"] ??= "16";

    // The canvas is SVG_CANVAS units across: a viewBox of 1 enlarges everything 400 times before any transform.
    const [, , boxWidth, boxHeight] = viewBox.split(" ").map(Number);
    const root: OpenNode = {
      node: this.nextNode++,
      tag: "svg",
      depth: 0,
      weight: 1,
      hidden: false,
      inClip: false,
      clips: 0,
      dashes: 0,
      pathData: 0,
      layers: 0,
      text: 0,
      scale: SVG_CANVAS / Math.min(boxWidth, boxHeight),
      ownScale: 1,
      childScale: 1,
      // The defaults: a stroke one unit wide, a black fill.
      strokeWidth: rootAttrs["stroke-width"] === undefined ? 1 : units(rootAttrs["stroke-width"], Math.hypot(boxWidth, boxHeight) / Math.SQRT2),
      ownStroke: null,
      fillNone: rootAttrs.fill === "none",
      ownFill: null,
      inLayer: rootAttrs.opacity !== undefined && Number(rootAttrs.opacity) !== 1,
      fontSize: units(rootAttrs["font-size"], 0),
      paint: noPaint(),
      sourceId,
      pendingText: "",
      textChars: 0,
    };
    this.view = { width: boxWidth, height: boxHeight };
    if (sourceId !== null) {
      const entry = this.ids.get(sourceId);
      if (entry) {
        entry.defined = true;
        entry.tag ??= "svg";
      }
    }
    this.renderWeight = 1;
    this.stats.elements = 1;
    this.stack.push(root);
    this.pendingRoot = { kind: "open", node: root.node, parent: null, tag: "svg", attrs: rootAttrs };
  }

  private onClose(): void {
    if (this.parserStopped) return;
    if (this.skipDepth > 0) {
      this.skipDepth--;
      return;
    }
    const node = this.stack.pop();
    if (!node) return;
    const parent = this.stack.at(-1);

    if (!parent) {
      // The root closed.
      if (!this.rootEmitted) {
        // A false start. Resume scanning right after this close tag.
        this.restartAt = (this.parser?.endIndex ?? 0) + 1;
        this.stopParser();
        return;
      }
      this.flushText(node);
      this.emit({ kind: "close", node: node.node });
      this.state = "done";
      this.stopParser();
      return;
    }

    this.flushText(node);
    this.emit({ kind: "close", node: node.node });
    parent.weight += node.weight;
    parent.clips += node.clips;
    parent.dashes += node.dashes;
    parent.pathData += node.pathData;
    parent.layers += node.layers;
    parent.text += node.text;
    // What this element does to its content, as seen from its parent.
    const reach = node.ownScale * node.childScale;
    parent.childScale = Math.max(parent.childScale, reach);
    // An element that sets the fill or the stroke width settles it for the shapes below that set none.
    const paint = node.paint;
    if (node.ownFill !== null) {
      if (node.ownFill) paint.fixed += paint.fill;
      paint.fill = 0;
    }
    if (node.ownStroke !== null) {
      paint.fixed += looseStrokeArea(paint.outline, paint.joins, node.ownStroke);
      paint.outline = 0;
      paint.joins = 0;
    }
    // Area grows with the square of the element's own transform.
    const grown = node.ownScale * node.ownScale;
    const seen: Paint = {
      fixed: times(paint.fixed, grown),
      fill: times(paint.fill, grown),
      outline: times(paint.outline, grown),
      joins: times(paint.joins, grown),
      shapes: paint.shapes,
    };
    parent.paint.fixed += seen.fixed;
    parent.paint.fill += seen.fill;
    parent.paint.outline += seen.outline;
    parent.paint.joins += seen.joins;
    parent.paint.shapes += seen.shapes;
    if (node.sourceId !== null) {
      const entry = this.ids.get(node.sourceId);
      if (entry && entry.weight === null) {
        entry.weight = node.weight;
        entry.clips = node.clips;
        entry.dashes = node.dashes;
        entry.pathData = node.pathData;
        entry.layers = node.layers;
        entry.text = node.text;
        entry.scale = reach;
        entry.paint = seen;
      }
    }
  }

  private onText(text: string): void {
    if (this.parserStopped || this.skipDepth > 0) return;
    const node = this.stack.at(-1);
    if (!node || !TEXT_TAGS.has(node.tag)) return;
    let room = Math.min(this.limits.maxTextChars - node.textChars, this.limits.maxTextTotal - this.text);
    // Each character is a shape the size of the font, and takes its share of the paint budget.
    const glyph = glyphSize(node.fontSize);
    const filled = fillArea("text", glyph);
    const most = node.inLayer ? LAYER_CANVASES : 1;
    const each = canvases(node.inClip || !node.fillNone ? filled : 0, node.scale, most) + (node.inClip ? 0 : canvases(strokeArea(glyph, node.strokeWidth), node.scale, most));
    if (!node.hidden && each > 0) room = Math.min(room, Math.floor((this.limits.maxPaint - this.paint) / each));
    if (room <= 0) return;
    const piece = text.length > room ? text.slice(0, room) : text;
    node.pendingText += piece;
    node.textChars += piece.length;
    node.text += piece.length;
    this.text += piece.length;
    if (!node.hidden) {
      this.paint += piece.length * each;
      this.stats.paint = Math.round(this.paint * 100) / 100;
    }
    // For a copy made later: settled when this element closes, like a shape's.
    const paint = node.paint;
    paint.shapes += piece.length;
    if (node.inClip) paint.fixed += piece.length * filled;
    else {
      paint.fill += piece.length * filled;
      paint.outline += piece.length * glyph.outline;
      paint.joins += piece.length;
    }
  }

  private drop(): void {
    this.skipDepth = 1;
    this.stats.droppedElements++;
  }

  private flushText(node: OpenNode): void {
    if (!node.pendingText) return;
    const clean = V.stripInvisible(V.stripPictographs(V.stripBadChars(node.pendingText)));
    const text = this.redact ? redactText(clean, this.redact) : clean;
    node.pendingText = "";
    if (!text) return;
    this.heldText?.raw.push(clean);
    this.emit({ kind: "text", node: node.node, text });
  }

  /** Closes every open element, innermost first, and ends the stream. */
  private closeAll(): void {
    if (this.rootEmitted) {
      for (let i = this.stack.length - 1; i >= 0; i--) {
        const node = this.stack[i];
        this.flushText(node);
        this.emit({ kind: "close", node: node.node });
      }
    }
    this.stack = [];
    this.pendingRoot = null;
    this.state = "done";
    this.stopParser();
  }

  private emit(op: SvgOp): void {
    const held = this.heldText;
    if (held) {
      held.ops.push(op);
      if (op.kind === "close" && op.node === held.node) this.releaseText();
      return;
    }
    this.all.push(op);
    this.out.push(op);
  }

  /**
   * Lets a held `<text>` element go. Each piece of text was redacted on its
   * own. A name split across tspans ("Qw<tspan>en</tspan>"), or a name in
   * one and its version in the next ("Qwen<tspan>3.5 9B</tspan>"), only
   * shows up in the whole: when the whole text redacted at once is not the
   * pieces put together, the element keeps one "???" and no other text.
   */
  private releaseText(): void {
    const held = this.heldText;
    if (!held) return;
    this.heldText = null;
    let ops = held.ops;
    if (this.redact && held.raw.length > 1) {
      const pieces = ops.map((op) => (op.kind === "text" ? op.text : "")).join("");
      if (redactText(held.raw.join(""), this.redact) !== pieces) {
        let first = true;
        ops = ops.flatMap((op): SvgOp[] => {
          if (op.kind !== "text") return [op];
          if (!first) return [];
          first = false;
          return [{ ...op, text: REDACTED_TEXT }];
        });
      }
    }
    for (const op of ops) {
      this.all.push(op);
      this.out.push(op);
    }
  }

  // Attributes.

  private opaqueId = (sourceId: string): string => {
    let entry = this.ids.get(sourceId);
    if (!entry) {
      entry = {
        opaque: `${this.prefix}-${this.nextId++}`,
        defined: false,
        duplicate: false,
        weight: null,
        tag: null,
        clips: 0,
        dashes: 0,
        pathData: 0,
        layers: 0,
        text: 0,
        scale: 1,
        paint: noPaint(),
        boxUnits: false,
      };
      this.ids.set(sourceId, entry);
      this.byOpaque.set(entry.opaque, entry);
    }
    return entry.opaque;
  };

  /** An element with this id that has closed, is the only one with it, and has one of these tags. */
  private closedRef(sourceId: string, tags: ReadonlySet<SvgTag> | null): IdEntry | null {
    const entry = this.ids.get(sourceId);
    if (!entry || entry.weight === null || entry.duplicate) return null;
    return tags === null || (entry.tag !== null && tags.has(entry.tag)) ? entry : null;
  }

  private readonly paintRef: V.RefResolver = (id) => this.closedRef(id, PAINT_SERVER_TAGS)?.opaque ?? null;
  private readonly clipRef: V.RefResolver = (id) => this.closedRef(id, CLIP_TAGS)?.opaque ?? null;

  private sanitizeAttrs(
    tag: SvgTag,
    raw: Record<string, string>,
  ): { attrs: Record<string, string>; sourceId: string | null; refWeight: number; refEntry: IdEntry | null } {
    const attrs: Record<string, string> = {};
    let sourceId: string | null = null;
    let hrefId: string | null = null;
    let style: string | undefined;

    for (const [rawName, rawValue] of Object.entries(raw)) {
      const lower = rawName.toLowerCase();
      if (lower === "style") {
        style = rawValue;
        continue;
      }
      // Namespace declarations are expected. The serializer writes the SVG one itself.
      if (lower === "xmlns" || lower.startsWith("xmlns:")) continue;
      const name: SvgAttrName | undefined = lower === "xlink:href" ? "href" : canonicalAttr(rawName);
      if (!name) {
        this.stats.droppedAttrs++;
        continue;
      }
      if (name === "id") {
        // An element has one id: the first one written ("id" and "ID" are two attributes to the parser).
        // A second would move `sourceId` on and leave the first never marked as taken.
        if (sourceId !== null) {
          this.stats.droppedAttrs++;
          continue;
        }
        const id = V.cleanValue(rawValue);
        if (id && id.length <= 128) {
          sourceId = id;
          // Only the first element with an id keeps it. A browser resolves a reference to the first
          // element with that id and the rasterizer to the last, so a second one could show the judge
          // a different picture, or point a gradient back at itself and loop the rasterizer.
          if (this.ids.get(id)?.defined) this.stats.droppedAttrs++;
          else attrs.id = this.opaqueId(id);
        } else this.stats.droppedAttrs++;
        continue;
      }
      if (name === "href") {
        const id = HREF_TAGS.has(tag) ? V.parseHref(V.cleanValue(rawValue)) : null;
        if (id === null) this.stats.droppedAttrs++;
        else hrefId = id;
        continue;
      }
      const value = this.checkValue(name, rawValue);
      if (value === null) this.stats.droppedAttrs++;
      else attrs[name] = value;
    }

    if (style !== undefined) {
      const declarations = V.parseStyle(style);
      if (declarations === null) this.stats.droppedAttrs++;
      for (const [property, rawValue] of declarations ?? []) {
        const name = canonicalAttr(property);
        if (!name || !("css" in SVG_ATTRS[name])) {
          this.stats.droppedAttrs++;
          continue;
        }
        const value = this.checkValue(name, rawValue);
        // A style declaration beats the attribute of the same name, as in CSS.
        if (value === null) this.stats.droppedAttrs++;
        else attrs[name] = value;
      }
    }

    // `href` may only point at an element that has already closed, so a
    // reference can never form a cycle, and `<use>` cannot multiply past
    // maxRenderWeight. A gradient inherits only from another gradient.
    let refWeight = 0;
    let refEntry: IdEntry | null = null;
    if (hrefId !== null) {
      const entry = this.closedRef(hrefId, tag === "use" ? null : PAINT_SERVER_TAGS);
      if (entry) {
        attrs.href = `#${entry.opaque}`;
        refEntry = entry;
        if (tag === "use") refWeight = entry.weight ?? 0;
      } else this.stats.droppedAttrs++;
    }
    return { attrs, sourceId, refWeight, refEntry };
  }

  private checkValue(name: SvgAttrName, rawValue: string): string | null {
    const value = V.cleanValue(rawValue);
    if (!value) return null;
    const spec = SVG_ATTRS[name];
    if (spec.kind === "path") return V.checkPath(value, this.limits.maxPathChars);
    if (spec.kind === "points") return V.checkPoints(value, this.limits.maxPathChars);
    if (value.length > this.limits.maxAttrChars) return null;
    switch (spec.kind) {
      case "length":
        if (name === "font-size" && !(FONT_SIZE_RE.test(value) && userUnits(value) <= MAX_FONT_SIZE)) return null;
        return V.checkLength(name, value);
      case "list":
        return V.checkList(name, value);
      case "keyword":
        return V.checkKeyword(name, value);
      case "color": {
        const color = V.checkColor(value);
        // `color` is what `currentColor` means. Set to itself it takes the page's text color in
        // the browser and black in the rasterizer.
        return name === "color" && color === "currentColor" ? null : color;
      }
      case "paint":
        return V.checkPaint(value, this.paintRef);
      case "ref":
        return V.checkRef(value, this.clipRef);
      case "transform":
        return V.checkTransform(value);
      case "aspect":
        return V.checkAspect(value);
      case "viewBox":
        return V.checkViewBox(value);
      case "font":
        return V.checkFont(value);
      default:
        // `id` and `href` are handled by the caller.
        return null;
    }
  }
}

export interface SanitizedSvg {
  /** Clean SVG string, closed. Empty when there is no drawing. */
  svg: string;
  ops: SvgOp[];
  stats: SvgStats;
  hasDrawing: boolean;
}

/** Runs a whole model response through the engine at once. */
export function sanitizeSvg(raw: string, options: SvgStreamOptions): SanitizedSvg {
  const stream = new SvgStream(options);
  stream.push(raw);
  stream.finish();
  return {
    svg: stream.hasDrawing ? stream.toSvg() : "",
    ops: [...stream.ops],
    stats: { ...stream.stats },
    hasDrawing: stream.hasDrawing,
  };
}
