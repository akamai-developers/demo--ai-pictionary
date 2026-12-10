import { describe, expect, it } from "vitest";
import { DrawingTree, reactProps, type DrawElement } from "@/client/drawing-tree";
import { sanitizeSvg } from "@/server/svg/engine";
import type { SvgOp } from "@/shared/protocol";

const open = (node: number, parent: number | null, tag: string, attrs: Record<string, string> = {}): SvgOp =>
  ({ kind: "open", node, parent, tag, attrs }) as SvgOp;
const text = (node: number, value: string): SvgOp => ({ kind: "text", node, text: value });
const close = (node: number): SvgOp => ({ kind: "close", node });

function child(el: DrawElement, index: number): DrawElement {
  const found = el.children[index];
  if (!found || found.kind !== "element") throw new Error(`no element at ${index}`);
  return found;
}

describe("reactProps", () => {
  it("renames SVG attributes to React props and drops unknown names", () => {
    expect(reactProps({ "stroke-width": "4", viewBox: "0 0 400 400", href: "#x", onload: "alert(1)", class: "a" })).toEqual({
      strokeWidth: "4",
      viewBox: "0 0 400 400",
      href: "#x",
    });
  });
});

describe("DrawingTree", () => {
  it("builds the tree in document order, with text between children", () => {
    const tree = new DrawingTree();
    const ops: SvgOp[] = [
      open(0, null, "svg", { viewBox: "0 0 400 400" }),
      open(1, 0, "rect", { width: "400", height: "400", fill: "#fff" }),
      close(1),
      open(2, 0, "text", { x: "10", y: "20" }),
      text(2, "Hello "),
      open(3, 2, "tspan", { "font-weight": "bold" }),
      text(3, "big"),
      close(3),
      text(2, " world"),
      close(2),
      close(0),
    ];
    const root = tree.update("m-a", ops)!;
    expect(root.tag).toBe("svg");
    expect(root.props).toEqual({ viewBox: "0 0 400 400" });
    expect(child(root, 0).props).toEqual({ width: "400", height: "400", fill: "#fff" });
    const label = child(root, 1);
    expect(label.children.map((c) => (c.kind === "text" ? c.text : `<${c.tag}>`))).toEqual(["Hello ", "<tspan>", " world"]);
    expect(child(label, 1).props).toEqual({ fontWeight: "bold" });
    expect(tree.shapes).toBe(2);
  });

  it("copies only the changed path, so unchanged elements keep their identity", () => {
    const tree = new DrawingTree();
    const ops: SvgOp[] = [open(0, null, "svg"), open(1, 0, "g"), open(2, 1, "circle", { r: "5" }), close(2), open(3, 0, "rect")];
    const first = tree.update("m-a", ops)!;
    const group = child(first, 0);
    const circle = child(group, 0);
    const rect = child(first, 1);

    const second = tree.update("m-a", [...ops, open(4, 1, "path", { d: "M0 0L10 10" })])!;
    expect(second).not.toBe(first);
    expect(child(second, 0)).not.toBe(group);
    expect(child(child(second, 0), 0)).toBe(circle);
    expect(child(second, 1)).toBe(rect);
    expect(child(child(second, 0), 1).tag).toBe("path");
  });

  it("applies only new ops, and starts over for a new drawing", () => {
    const tree = new DrawingTree();
    const ops: SvgOp[] = [open(0, null, "svg"), open(1, 0, "circle", { r: "5" })];
    const root = tree.update("m1-a", ops);
    expect(tree.update("m1-a", ops)).toBe(root);
    // A reconnect sends the same ops in new objects: nothing is rebuilt.
    expect(tree.update("m1-a", structuredClone(ops))).toBe(root);

    const other = tree.update("m2-a", [open(0, null, "svg"), open(1, 0, "rect")])!;
    expect(other).not.toBe(root);
    expect(child(other, 0).tag).toBe("rect");
    expect(tree.update("m2-a", [])).toBeNull();
  });

  it("gives painted shapes an entrance, and nothing else", () => {
    const tree = new DrawingTree();
    const root = tree.update("m-a", [
      open(0, null, "svg"),
      open(1, 0, "defs"),
      open(2, 1, "linearGradient", { id: "g" }),
      open(3, 2, "stop", { offset: "0" }),
      open(4, 1, "circle", { id: "dot", r: "4" }),
      open(5, 0, "clipPath", { id: "c" }),
      open(6, 5, "rect", { width: "10" }),
      open(7, 0, "g"),
      open(8, 7, "path", { d: "M0 0L5 5" }),
      open(9, 7, "line", { x2: "9", "stroke-dasharray": "4 2" }),
      open(10, 0, "use", { href: "#dot" }),
      open(11, 0, "text"),
      open(12, 11, "tspan"),
    ])!;
    const entrances = new Map<number, string>();
    const walk = (el: DrawElement) => {
      entrances.set(el.node, el.entrance);
      for (const c of el.children) if (c.kind === "element") walk(c);
    };
    walk(root);
    expect(Object.fromEntries(entrances)).toEqual({
      0: "none",
      1: "none",
      2: "none",
      3: "none",
      4: "none",
      5: "none",
      6: "none",
      7: "none",
      8: "stroke",
      9: "fade",
      10: "fade",
      11: "fade",
      12: "none",
    });
    expect(tree.shapes).toBe(4);
    expect(tree.newestShape).toBe(11);
  });

  it("shows ops from a snapshot without an entrance", () => {
    const tree = new DrawingTree();
    const ops: SvgOp[] = [open(0, null, "svg"), open(1, 0, "circle"), open(2, 0, "rect"), open(3, 0, "path", { d: "M0 0" })];
    const root = tree.update("m-a", ops, 3)!;
    expect(root.children.map((c) => (c.kind === "element" ? c.entrance : "text"))).toEqual(["none", "none", "stroke"]);
  });

  it("ignores ops for unknown parents and a second root", () => {
    const tree = new DrawingTree();
    const root = tree.update("m-a", [open(0, null, "svg"), open(1, 9, "circle"), open(2, null, "svg"), text(7, "x")])!;
    expect(root.children).toEqual([]);
  });

  it("rebuilds a real drawing from the engine's ops", () => {
    const { ops } = sanitizeSvg(
      '<svg viewBox="0 0 400 400"><defs><linearGradient id="sky"><stop offset="0" stop-color="#9cf"/></linearGradient></defs>' +
        '<rect width="400" height="400" fill="url(#sky)"/><g stroke="#222"><circle cx="200" cy="200" r="50" style="fill:#f80"/></g>' +
        "<text x=\"20\" y=\"380\">Hi</text></svg>",
      { idPrefix: "m1-a" },
    );
    const tree = new DrawingTree();
    const root = tree.update("m1-a", ops)!;
    const json = JSON.stringify(root);
    expect(json).toContain('"fill":"url(#m1-a');
    expect(json).toContain('"stopColor":"#9cf"');
    expect(tree.shapes).toBe(3);
  });
});

describe("the tree as a second check on what the server sent", () => {
  const open = (node: number, parent: number | null, tag: string, attrs: Record<string, unknown> = {}): SvgOp =>
    ({ kind: "open", node, parent, tag, attrs }) as unknown as SvgOp;
  const tagsOf = (root: DrawElement | null): string[] => {
    const out: string[] = [];
    const walk = (el: DrawElement) => {
      out.push(el.tag);
      for (const child of el.children) if (child.kind === "element") walk(child);
    };
    if (root) walk(root);
    return out;
  };

  it("builds no element a drawing may not have, and nothing inside one", () => {
    const ops: SvgOp[] = [
      open(0, null, "svg"),
      open(1, 0, "script"),
      { kind: "text", node: 1, text: "alert(document.domain)" },
      open(2, 0, "foreignObject"),
      open(3, 2, "iframe"),
      open(4, 0, "style"),
      { kind: "text", node: 4, text: "body{display:none}" },
      open(5, 0, "a", { href: "https://evil.example" }),
      open(6, 5, "circle"),
      open(7, 0, "image"),
      open(8, 0, "animate"),
      open(9, 0, "title"),
      open(10, 0, "SVG"),
      open(11, 0, "circle"),
    ];
    const root = new DrawingTree().update("m1-a", ops);
    expect(tagsOf(root)).toEqual(["svg", "circle"]);
    expect(JSON.stringify(root)).not.toMatch(/alert|display:none|evil/);
  });

  it("takes only an svg as the root", () => {
    expect(new DrawingTree().update("m1-a", [open(0, null, "script"), open(1, 0, "circle")])).toBeNull();
    expect(new DrawingTree().update("m1-a", [open(0, null, "g"), open(1, 0, "circle")])).toBeNull();
    expect(new DrawingTree().update("m1-a", [{ kind: "open", node: 0, parent: null, tag: 7, attrs: {} } as unknown as SvgOp])).toBeNull();
  });

  it("drops a value that could point outside the drawing, or is not text", () => {
    expect(
      reactProps({
        href: "https://evil.example/x.svg#a",
        fill: "url(https://evil.example/a.svg#g)",
        stroke: "url(#m1-a-3)",
        "clip-path": "url(//evil.example)",
        opacity: { toString: "x" } as unknown as string,
        id: "m1-a-0",
        r: "5",
      }),
    ).toEqual({ stroke: "url(#m1-a-3)", id: "m1-a-0", r: "5" });
    // The engine writes a reference alone, never with a second paint after it.
    expect(reactProps({ href: "#m1-a-0", fill: "url(#m1-a-1)", stroke: "url(#m1-a-1) rgba(1,2,3,0.5)" })).toEqual({ href: "#m1-a-0", fill: "url(#m1-a-1)" });
    expect(reactProps({ fill: "url(#a) url(evil.example)", stroke: "url(#a) var(x)", "clip-path": "URL(#a)" })).toEqual({});
    expect(reactProps(null as unknown as Record<string, string>)).toEqual({});
  });

  it("skips an op it cannot read and never throws", () => {
    const tree = new DrawingTree();
    const ops = [
      open(0, null, "svg"),
      null,
      7,
      { kind: "open", node: 1, parent: 0, tag: "circle" },
      { kind: "open", node: 2, parent: 0, tag: "rect", attrs: null },
      { kind: "open", node: 3, parent: 0, tag: "path", attrs: "d" },
      { kind: "text", node: 0, text: { toString: () => "x" } },
      { kind: "open", node: 4, parent: 0, tag: "text", attrs: {} },
      { kind: "text", node: 4, text: 12 },
    ] as unknown as SvgOp[];
    let root: ReturnType<DrawingTree["update"]> = null;
    expect(() => (root = tree.update("m1-a", ops))).not.toThrow();
    expect(tagsOf(root!)).toEqual(["svg", "circle", "rect", "path", "text"]);
    expect(JSON.stringify(root)).not.toContain("toString");
  });
});
