/**
 * Drawing ops to a tree the booth can render as React elements.
 *
 * Ops arrive one at a time and only ever append (protocol.ts). The tree is
 * built incrementally and immutably: an op replaces the element it touches
 * and every ancestor with updated copies, and leaves every other element
 * object as it was. A memoized renderer then skips every unchanged subtree,
 * so a drawing with 600 elements costs a few re-renders per op, not 600.
 *
 * The server already sanitized every op. This is the second check, in case
 * it ever lets something through: an element that is not in the shared
 * allowlist (src/shared/svg-schema.ts) is not built, an attribute that is
 * not in it is dropped, and a value that could load or point at anything
 * outside the drawing is dropped too. React would otherwise render a
 * `<script>` op as a script element.
 */

import { SVG_ATTRS, SHAPE_TAGS, isSvgTag, type SvgAttrName, type SvgTag } from "@/shared/svg-schema";
import type { SvgOp } from "@/shared/protocol";

/**
 * How an element appears:
 * - `stroke`: its outline draws on, its fill fades in behind it
 * - `fade`: it fades in (text, `<use>`, shapes with their own dash pattern)
 * - `none`: it is just there (containers, definitions, anything from a snapshot)
 */
export type Entrance = "none" | "stroke" | "fade";

export interface DrawElement {
  readonly kind: "element";
  /** The op's node number. Unique in one drawing; the React key. */
  readonly node: number;
  readonly tag: SvgTag;
  readonly props: Readonly<Record<string, string>>;
  /** Child elements and text, in document order. */
  readonly children: readonly DrawChild[];
  readonly entrance: Entrance;
}

export interface DrawText {
  readonly kind: "text";
  readonly text: string;
}

export type DrawChild = DrawElement | DrawText;

/** Elements whose content is never painted where it stands: definitions and metadata. */
const UNPAINTED: ReadonlySet<SvgTag> = new Set<SvgTag>(["defs", "clipPath", "linearGradient", "radialGradient"]);

/** Shapes with an outline that can draw on. */
const OUTLINED: ReadonlySet<SvgTag> = new Set<SvgTag>(["path", "circle", "ellipse", "rect", "line", "polyline", "polygon"]);

/**
 * SVG attribute names to React prop names. Unknown names are dropped. So
 * is any value that is not a string, an `href` that is not `#id`, and a
 * `url()` that is not `url(#id)`: the engine only ever writes those forms.
 */
export function reactProps(attrs: Readonly<Record<string, string>>): Record<string, string> {
  const props: Record<string, string> = {};
  if (!attrs || typeof attrs !== "object") return props;
  for (const [name, value] of Object.entries(attrs)) {
    if (!Object.hasOwn(SVG_ATTRS, name) || typeof value !== "string") continue;
    if (name === "href" && !value.startsWith("#")) continue;
    if (/url\(/i.test(value) && !/^url\(#[A-Za-z0-9_-]+\)$/.test(value)) continue;
    props[SVG_ATTRS[name as SvgAttrName].react] = value;
  }
  return props;
}

function entranceFor(tag: SvgTag, attrs: Readonly<Record<string, string>>, painted: boolean, settled: boolean): Entrance {
  if (settled || !painted || !SHAPE_TAGS.has(tag)) return "none";
  // Drawing the outline on would replace the model's own dash pattern while it runs.
  if (OUTLINED.has(tag) && !("stroke-dasharray" in attrs)) return "stroke";
  return "fade";
}

interface Slot {
  el: DrawElement;
  parent: number | null;
  /** Painted where it stands: not inside defs, a gradient, or a clip path. */
  painted: boolean;
}

/** Index of `child` in `children`, looking from the end: new ops almost always touch the last child. */
function lastIndexOf(children: readonly DrawChild[], child: DrawChild): number {
  for (let i = children.length - 1; i >= 0; i--) if (children[i] === child) return i;
  return -1;
}

export class DrawingTree {
  private slots = new Map<number, Slot>();
  private root: DrawElement | null = null;
  private applied = 0;
  private key: string | null = null;
  private shapeCount = 0;
  private newest: number | null = null;

  /**
   * Applies the ops not applied yet and returns the root. `key` names the
   * drawing (match and side); a new key starts over. Ops before `settled`
   * were already on screen when the client joined, so they get no entrance.
   */
  update(key: string, ops: readonly SvgOp[], settled = 0): DrawElement | null {
    if (key !== this.key || ops.length < this.applied) this.reset(key);
    for (let i = this.applied; i < ops.length; i++) this.apply(ops[i], i < settled);
    this.applied = ops.length;
    return this.root;
  }

  /** Painted shapes so far. */
  get shapes(): number {
    return this.shapeCount;
  }

  /** Node of the newest painted shape with an entrance, or null. */
  get newestShape(): number | null {
    return this.newest;
  }

  private reset(key: string): void {
    this.key = key;
    this.slots = new Map();
    this.root = null;
    this.applied = 0;
    this.shapeCount = 0;
    this.newest = null;
  }

  private apply(incoming: SvgOp, settled: boolean): void {
    if (!incoming || typeof incoming !== "object") return;
    // An op with no attributes object is treated as one with none.
    const op: SvgOp =
      incoming.kind === "open" && (!incoming.attrs || typeof incoming.attrs !== "object") ? { ...incoming, attrs: {} } : incoming;
    if (op.kind === "close") return;
    if (op.kind === "text") {
      if (typeof op.text !== "string" || !op.text || !this.slots.has(op.node)) return;
      const text: DrawText = { kind: "text", text: op.text };
      this.replace(op.node, (el) => ({ ...el, children: [...el.children, text] }));
      return;
    }
    if (this.slots.has(op.node)) return;
    // Only elements a drawing may have, and only an `<svg>` at the root. The children of an element
    // that is refused here are never built either: their parent has no slot.
    if (typeof op.tag !== "string" || !isSvgTag(op.tag) || (op.parent === null && op.tag !== "svg")) return;
    if (op.parent === null) {
      // One root per drawing.
      if (this.root) return;
      const el: DrawElement = { kind: "element", node: op.node, tag: op.tag, props: reactProps(op.attrs), children: [], entrance: "none" };
      this.slots.set(op.node, { el, parent: null, painted: true });
      this.root = el;
      return;
    }
    const parent = this.slots.get(op.parent);
    if (!parent) return;
    const painted = parent.painted && !UNPAINTED.has(parent.el.tag) && !UNPAINTED.has(op.tag);
    const entrance = entranceFor(op.tag, op.attrs, painted, settled);
    const el: DrawElement = { kind: "element", node: op.node, tag: op.tag, props: reactProps(op.attrs), children: [], entrance };
    this.slots.set(op.node, { el, parent: op.parent, painted });
    if (painted && SHAPE_TAGS.has(op.tag)) {
      this.shapeCount += 1;
      if (entrance !== "none") this.newest = op.node;
    }
    this.replace(op.parent, (p) => ({ ...p, children: [...p.children, el] }));
  }

  /** Replaces one element and every ancestor with updated copies. */
  private replace(node: number, update: (el: DrawElement) => DrawElement): void {
    let slot = this.slots.get(node);
    if (!slot) return;
    let next = update(slot.el);
    for (;;) {
      const old = slot.el;
      slot.el = next;
      if (slot.parent === null) {
        this.root = next;
        return;
      }
      const parentSlot: Slot | undefined = this.slots.get(slot.parent);
      if (!parentSlot) return;
      const children = [...parentSlot.el.children];
      const index = lastIndexOf(children, old);
      if (index === -1) return;
      children[index] = next;
      next = { ...parentSlot.el, children };
      slot = parentSlot;
    }
  }
}
