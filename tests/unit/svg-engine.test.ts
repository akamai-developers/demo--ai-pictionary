import { describe, expect, it } from "vitest";
import { SVG_LIMITS } from "@config/arena";
import { COLORS } from "@config/brand";
import { SvgStream, sanitizeSvg, type SvgStreamOptions } from "@/server/svg/engine";
import { serializeOps } from "@/server/svg/serialize";
import { blindRedactor, REDACTED_TEXT } from "@/server/svg/redact";
import type { SvgOp } from "@/shared/protocol";
import { KEYWORD_ATTRS, MAX_NUMBER, checkColor, transformScale } from "@/server/svg/values";
import { SVG_ATTRS, SVG_FONT } from "@/shared/svg-schema";
import { assertCleanOps, assertWellFormed, fixtures } from "../helpers/svg";

const OPTS: SvgStreamOptions = { idPrefix: "m1-a" };

function run(raw: string, options: Partial<SvgStreamOptions> = {}) {
  return sanitizeSvg(raw, { ...OPTS, ...options });
}

/** The open ops, without the root. */
function shapes(ops: readonly SvgOp[]) {
  return ops.filter((op): op is Extract<SvgOp, { kind: "open" }> => op.kind === "open" && op.parent !== null);
}

function rootAttrs(ops: readonly SvgOp[]) {
  const root = ops[0];
  if (root?.kind !== "open" || root.parent !== null) throw new Error("No root op");
  return root.attrs;
}

describe("finding the drawing", () => {
  const svg = '<svg viewBox="0 0 400 400"><circle cx="200" cy="200" r="50" fill="red"/></svg>';

  it("gives the same drawing with or without fences and prose around it", () => {
    const plain = run(svg).svg;
    expect(plain).toContain("<circle");
    expect(run("```svg\n" + svg + "\n```").svg).toBe(plain);
    expect(run("Here is your drawing:\n\n" + svg + "\n\nHope you like it!").svg).toBe(plain);
    expect(run("```xml\n<?xml version=\"1.0\"?>\n<!DOCTYPE svg>\n" + svg + "```").svg).toBe(plain);
  });

  it("skips a think block, even one that mentions svg tags", () => {
    const raw = `<think>I will draw <svg viewBox="0 0 10 10"><rect width="9" height="9"/></svg> no wait</think>${svg}`;
    const out = run(raw);
    expect(out.svg).toBe(run(svg).svg);
    expect(out.svg).not.toContain("<rect");
  });

  it("treats a root that closes empty as a false start and keeps looking", () => {
    const raw = `I'll use an <svg> element and close it with </svg>, like this:\n${svg}`;
    expect(run(raw).svg).toBe(run(svg).svg);
    expect(run(`Self-closing <svg/> first. ${svg}`).svg).toBe(run(svg).svg);
  });

  it("finds <svg split across chunks", () => {
    const stream = new SvgStream(OPTS);
    for (const piece of ["Sure! <s", "v", "g", " viewBox='0 0 400 400'><circ", "le r='5'/></svg>"]) stream.push(piece);
    stream.finish();
    expect(stream.hasDrawing).toBe(true);
    expect(shapes(stream.ops).map((op) => op.tag)).toEqual(["circle"]);
  });

  it("is case-insensitive about the root tag", () => {
    expect(run("<SVG viewBox='0 0 400 400'><circle r='5'/></SVG>").hasDrawing).toBe(true);
  });

  it("ignores everything after the root closes, a second drawing included", () => {
    const out = run(`${svg}\n<svg><rect width="10" height="10"/></svg>`);
    expect(out.svg).not.toContain("<rect");
  });

  it("has no drawing when there is no svg, an empty root, or only defs", () => {
    expect(run("I cannot draw that.").hasDrawing).toBe(false);
    expect(run("<svg></svg>").hasDrawing).toBe(false);
    expect(run("<svg><defs><linearGradient id='g'/></defs></svg>").hasDrawing).toBe(false);
    expect(run("I cannot draw that.").svg).toBe("");
    expect(run("I cannot draw that.").ops).toEqual([]);
  });
});

describe("ops", () => {
  it("numbers nodes in document order and closes children before parents", () => {
    const { ops } = run('<svg><g fill="red"><circle r="1"/><rect width="2" height="2"/></g><path d="M0 0L1 1"/></svg>');
    expect(ops).toEqual([
      expect.objectContaining({ kind: "open", node: 0, parent: null, tag: "svg" }),
      { kind: "open", node: 1, parent: 0, tag: "g", attrs: { fill: "red" } },
      { kind: "open", node: 2, parent: 1, tag: "circle", attrs: { r: "1" } },
      { kind: "close", node: 2 },
      { kind: "open", node: 3, parent: 1, tag: "rect", attrs: { width: "2", height: "2" } },
      { kind: "close", node: 3 },
      { kind: "close", node: 1 },
      { kind: "open", node: 4, parent: 0, tag: "path", attrs: { d: "M0 0L1 1" } },
      { kind: "close", node: 4 },
      { kind: "close", node: 0 },
    ]);
  });

  it("emits an open group before its children arrive", () => {
    const stream = new SvgStream(OPTS);
    stream.push("<svg><g stroke='blue'><circle r='1'/>");
    const early = stream.ops.map((op) => op.kind + (op.kind === "open" ? `:${op.tag}` : ""));
    expect(early).toEqual(["open:svg", "open:g", "open:circle", "close"]);
  });

  it("holds the root back until its first child", () => {
    const stream = new SvgStream(OPTS);
    expect(stream.push("<svg viewBox='0 0 400 400'>")).toEqual([]);
    const ops = stream.push("<rect width='1' height='1'/>");
    expect(ops.map((op) => op.kind)).toEqual(["open", "open", "close"]);
  });

  it("closes whatever is open when the stream ends early, releasing a held text element", () => {
    const stream = new SvgStream(OPTS);
    // A <text> element is held until it closes (see "redacts a name split across tspans").
    expect(stream.push("<svg><g><text x='1'>Hello <tspan>wor").map((op) => op.kind)).toEqual(["open", "open"]);
    const closing = stream.finish();
    expect(closing).toEqual([
      { kind: "open", node: 2, parent: 1, tag: "text", attrs: { x: "1" } },
      { kind: "text", node: 2, text: "Hello " },
      { kind: "open", node: 3, parent: 2, tag: "tspan", attrs: {} },
      { kind: "text", node: 3, text: "wor" },
      { kind: "close", node: 3 },
      { kind: "close", node: 2 },
      { kind: "close", node: 1 },
      { kind: "close", node: 0 },
    ]);
    expect(stream.toSvg()).toContain("<text x=\"1\">Hello <tspan>wor</tspan></text></g></svg>");
    expect(stream.finish()).toEqual([]);
    expect(stream.push("<circle r='1'/>")).toEqual([]);
  });

  it("drops an element whose open tag is cut off", () => {
    const { ops } = run('<svg><circle r="5"/><path d="M1 2 L');
    expect(shapes(ops).map((op) => op.tag)).toEqual(["circle"]);
  });

  it("serializes back to the same drawing it streamed", () => {
    const { ops, svg } = run('<svg viewBox="0 0 400 400"><g><circle r="1"/></g><text>a &amp; b</text></svg>');
    expect(serializeOps(ops)).toBe(svg);
    expect(svg).toBe(
      `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400" color="${COLORS.ink}" font-family="${SVG_FONT.sans}" font-size="16"><g><circle r="1"/></g><text>a &amp; b</text></svg>`,
    );
  });
});

describe("root", () => {
  it("keeps a valid viewBox and normalizes its spacing", () => {
    expect(rootAttrs(run("<svg viewBox='0,0, 800 600'><circle r='1'/></svg>").ops).viewBox).toBe("0 0 800 600");
  });

  it("derives a viewBox from width and height when there is none", () => {
    expect(rootAttrs(run("<svg width='500' height='300px'><circle r='1'/></svg>").ops).viewBox).toBe("0 0 500 300");
  });

  it("falls back to the 400 canvas", () => {
    for (const raw of ["<svg><circle r='1'/></svg>", "<svg viewBox='0 0 0 400' width='10%'><circle r='1'/></svg>"]) {
      expect(rootAttrs(run(raw).ops).viewBox).toBe("0 0 400 400");
    }
  });

  it("drops the model's size and transform and sets its own", () => {
    const { ops, svg } = run("<svg width='9999' height='9999' x='5' y='5' transform='scale(9)' viewBox='0 0 400 400'><circle r='1'/></svg>");
    const attrs = rootAttrs(ops);
    expect(attrs).not.toHaveProperty("width");
    expect(attrs).not.toHaveProperty("height");
    expect(attrs).not.toHaveProperty("transform");
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"')).toBe(true);
  });

  it("pins color, font family, and font size, unless the model set them", () => {
    expect(rootAttrs(run("<svg><circle r='1'/></svg>").ops)).toMatchObject({
      color: COLORS.ink,
      "font-family": SVG_FONT.sans,
      "font-size": "16",
    });
    expect(rootAttrs(run("<svg color='navy' font-size='20' fill='none'><circle r='1'/></svg>").ops)).toMatchObject({
      color: "navy",
      "font-size": "20",
      fill: "none",
    });
  });
});

describe("attributes", () => {
  it("fixes the case of camelCase tags and attributes", () => {
    const { ops } = run(
      "<svg viewbox='0 0 400 400'><defs><lineargradient id='g' gradientunits='userSpaceOnUse'><stop offset='0' stop-color='red'/></lineargradient><clippath id='c'><rect width='1' height='1'/></clippath></defs><rect fill='url(#g)' clip-path='url(#c)' width='5' height='5'/></svg>",
    );
    expect(rootAttrs(ops).viewBox).toBe("0 0 400 400");
    const tags = shapes(ops).map((op) => op.tag);
    expect(tags).toContain("linearGradient");
    expect(tags).toContain("clipPath");
    expect(shapes(ops).find((op) => op.tag === "linearGradient")?.attrs.gradientUnits).toBe("userSpaceOnUse");
  });

  it("turns style declarations into attributes, and style wins over the attribute", () => {
    const [circle] = shapes(run("<svg><circle r='5' fill='blue' style='fill: red !important; stroke-width:3;opacity:0.5'/></svg>").ops);
    expect(circle.attrs).toEqual({ r: "5", fill: "red", "stroke-width": "3", opacity: "0.5" });
  });

  it("ignores a bad style declaration and keeps the attribute", () => {
    const [circle] = shapes(run("<svg><circle r='5' fill='blue' style='fill: url(http://x.test/a); position: fixed; stroke: green'/></svg>").ops);
    expect(circle.attrs).toEqual({ r: "5", fill: "blue", stroke: "green" });
  });

  it("drops unknown attributes, class, and event handlers", () => {
    const [rect] = shapes(run("<svg><rect width='5' height='5' class='hidden fixed' onclick='x()' data-x='1' foo='bar' aria-label='a'/></svg>").ops);
    expect(rect.attrs).toEqual({ width: "5", height: "5" });
  });

  it("checks values by kind", () => {
    const [path, rect, line] = shapes(
      run(
        "<svg><path d='M10 10 L20 20 Z' transform='translate(5,5) rotate(45)' stroke-dasharray='5,5' fill='#ABCDEF'/>" +
          "<rect width='10px' height='50%' rx='1em' opacity='0.5' fill='rgb(10, 20, 30)' stroke='hsl(200deg 50% 50% / 0.5)'/>" +
          "<line x1='1rem' y1='10vw' x2='calc(1px + 2px)' y2='5' stroke-width='3' stroke-linecap='round'/></svg>",
      ).ops,
    );
    expect(path.attrs).toEqual({ d: "M10 10 L20 20 Z", transform: "translate(5,5) rotate(45)", "stroke-dasharray": "5 5", fill: "#ABCDEF" });
    // Colors come out in the one form both the browser and the rasterizer read.
    expect(rect.attrs).toEqual({ width: "10px", height: "50%", rx: "1em", opacity: "0.5", fill: "rgb(10,20,30)", stroke: "rgba(64,149,191,0.5)" });
    // rem and viewport units depend on the page around the drawing. calc() is not a length here.
    expect(line.attrs).toEqual({ y2: "5", "stroke-width": "3", "stroke-linecap": "round" });
  });

  it("cuts path data at the first character that is not path syntax", () => {
    const [path] = shapes(run("<svg><path d='M10 10 L20 20 oops L30 30'/></svg>").ops);
    expect(path.attrs.d).toBe("M10 10 L20 20");
  });

  it("caps long path data at a command boundary", () => {
    const d = "M0 0" + " L1 1".repeat(5000);
    const [path] = shapes(run(`<svg><path d='${d}'/></svg>`, { limits: { maxPathChars: 1000 } }).ops);
    expect(path.attrs.d.length).toBeLessThanOrEqual(1000);
    expect(path.attrs.d.endsWith("1 1")).toBe(true);
    expect(path.attrs.d.startsWith("M0 0 L1 1")).toBe(true);
  });

  it("maps every font family to one of the two bundled stacks", () => {
    const fonts = shapes(
      run(
        "<svg><text font-family='Arial, sans-serif'>a</text><text font-family=\"'Courier New', monospace\">b</text><text font-family='Comic Sans MS'>c</text><text font-family='Fira Code'>d</text><text>e</text></svg>",
      ).ops,
    ).map((op) => op.attrs["font-family"]);
    expect(fonts).toEqual([SVG_FONT.sans, SVG_FONT.mono, SVG_FONT.sans, SVG_FONT.mono, undefined]);
  });
});

describe("ids and references", () => {
  it("replaces ids with opaque ones and rewrites url() references to elements that have closed", () => {
    const { ops } = run(
      "<svg><rect fill='url(#later)' width='1' height='1'/><defs><linearGradient id='later'><stop offset='0' stop-color='red'/></linearGradient><linearGradient id='main-grad'/></defs><circle fill=\"url('#main-grad') red\" r='1'/><rect stroke='url(#later)' width='1' height='1'/></svg>",
    );
    const [rect, , gradient, , second, circle, after] = shapes(ops);
    expect(gradient.attrs.id).toBe("m1-a-0");
    // A reference forward paints what a missing one paints: nothing. None of 68 recorded drawings had one.
    expect(rect.attrs.fill).toBe("none");
    expect(second.attrs.id).toBe("m1-a-1");
    // The reference alone. With "red" kept beside it, a gradient with no stops paints red in the
    // rasterizer and nothing in a browser.
    expect(circle.attrs.fill).toBe("url(#m1-a-1)");
    expect(after.attrs.stroke).toBe("url(#m1-a-0)");
    assertCleanOps(ops, "m1-a");
  });

  it("gives two drawings disjoint ids", () => {
    const raw = "<svg><defs><linearGradient id='grad1'/></defs><rect fill='url(#grad1)' width='1' height='1'/></svg>";
    const a = run(raw, { idPrefix: "m9-a" }).svg;
    const b = run(raw, { idPrefix: "m9-b" }).svg;
    expect(a).toContain('id="m9-a-0"');
    expect(b).toContain('id="m9-b-0"');
    expect(b).not.toContain("m9-a");
  });

  it("cleans the prefix into a valid id start", () => {
    expect(run("<svg><g id='x'><circle r='1'/></g></svg>", { idPrefix: "9 bad/prefix!" }).svg).toContain('id="d9badprefix-0"');
  });

  it("lets <use> point at an element that has already closed", () => {
    const { ops } = run("<svg><circle id='dot' r='3'/><use href='#dot' x='10'/><use xlink:href='#dot' x='20'/></svg>");
    const uses = shapes(ops).filter((op) => op.tag === "use");
    expect(uses.map((op) => op.attrs.href)).toEqual(["#m1-a-0", "#m1-a-0"]);
  });

  it("drops <use> with a forward, missing, self, ancestor, or duplicate-id reference", () => {
    const cases = [
      "<svg><use href='#later'/><circle id='later' r='1'/></svg>",
      "<svg><use href='#nothing'/><circle r='1'/></svg>",
      "<svg><use id='me' href='#me'/><circle r='1'/></svg>",
      "<svg><g id='outer'><use href='#outer'/></g><circle r='1'/></svg>",
      "<svg><g id='twin'><circle r='1'/></g><g id='twin'><rect width='1' height='1'/></g><use href='#twin'/></svg>",
      "<svg><circle r='1'/><use href='other.svg#a'/><use href='#'/></svg>",
    ];
    for (const raw of cases) {
      expect(shapes(run(raw).ops).filter((op) => op.tag === "use"), raw).toEqual([]);
    }
  });

  it("gives an element one id, the first one written, so no id lands on two elements", () => {
    // "id" and "ID" are two attributes to the parser. The second used to move the element on to
    // "b" and leave "a" free for the next gradient: one opaque id on two elements, and the
    // browser paints the first where the rasterizer paints the last.
    const { ops, svg } = run(
      "<svg viewBox='0 0 400 400'><rect id='b' width='1' height='1'/><linearGradient id='a' ID='b'><stop offset='0' stop-color='#ff0000'/></linearGradient>" +
        "<linearGradient id='a'><stop offset='0' stop-color='#0000ff'/></linearGradient><rect width='100' height='100' fill='url(#a)'/></svg>",
    );
    const ids = shapes(ops).flatMap((op) => (op.attrs.id ? [op.attrs.id] : []));
    expect(ids).toEqual(["m1-a-0", "m1-a-1"]);
    expect(new Set(svg.match(/id="[^"]+"/g)).size).toBe(svg.match(/id="[^"]+"/g)!.length);
    // And a reference to an id that two elements claimed paints nothing, as before.
    expect(shapes(ops).at(-1)!.attrs.fill).toBe("none");
  });

  it("drops a gradient href that points forward but keeps the gradient", () => {
    const [, gradient] = shapes(run("<svg><defs><linearGradient id='a' href='#b'/><linearGradient id='b'/></defs><rect width='1' height='1'/></svg>").ops);
    expect(gradient.tag).toBe("linearGradient");
    expect(gradient.attrs).toEqual({ id: "m1-a-0" });
  });

  it("allows href only on use, gradients, and patterns", () => {
    const [rect] = shapes(run("<svg><g id='a'/><rect href='#a' width='1' height='1'/></svg>").ops).filter((op) => op.tag === "rect");
    expect(rect.attrs).not.toHaveProperty("href");
  });
});

describe("text", () => {
  it("keeps text only in text and tspan, in order", () => {
    const { svg } = run("<svg>stray<title>Cat</title><desc>A cat</desc><g>loose text<text x='1'>Hello <tspan font-weight='bold'>big</tspan> world</text></g></svg>");
    expect(svg).toContain('<text x="1">Hello <tspan font-weight="bold">big</tspan> world</text>');
    expect(svg).not.toContain("stray");
    expect(svg).not.toContain("loose");
    // Nothing shows a title or a description, and nothing redacted the whole of one.
    expect(svg).not.toMatch(/title|desc|Cat/);
  });

  it("decodes entities and escapes text on the way out", () => {
    const { ops, svg } = run("<svg><text>AT&amp;T &lt;b&gt; &#65;&#x42; &nbsp;</text></svg>");
    expect(ops.find((op) => op.kind === "text")).toMatchObject({ text: "AT&T <b> AB &nbsp;" });
    expect(svg).toContain("<text>AT&amp;T &lt;b&gt; AB &amp;nbsp;</text>");
  });

  it("removes emoji, which the bundled fonts cannot draw, and keeps symbols they can", () => {
    const { ops } = run("<svg><text>Ramen 🍜 time 👍🏽 🇯🇵 © ™ é →</text></svg>");
    expect(ops.find((op) => op.kind === "text")).toMatchObject({ text: "Ramen  time   © ™ é →" });
  });

  it("caps text per element", () => {
    const { ops } = run(`<svg><text>${"x".repeat(1000)}</text></svg>`, { limits: { maxTextChars: 50 } });
    expect(ops.find((op) => op.kind === "text")).toMatchObject({ text: "x".repeat(50) });
  });

  it("redacts model and maker names for the blind, with versions", () => {
    const redact = blindRedactor();
    const { svg } = run(
      "<svg><title>by Kimi</title><text>Drawn by Qwen3, GPT-4o and deepseek-v4-flash-0731</text><text>NVIDIA Nemotron rocks</text><text>Gemmasaurus is fine</text></svg>",
      { redact },
    );
    expect(svg).not.toMatch(/Kimi|title/);
    expect(svg).toContain(`Drawn by ${REDACTED_TEXT}, ${REDACTED_TEXT} and ${REDACTED_TEXT}`);
    expect(svg).toContain(`${REDACTED_TEXT} ${REDACTED_TEXT} rocks`);
    expect(svg).toContain("Gemmasaurus is fine");
  });

  it("redacts a name that arrives split across chunks", () => {
    const stream = new SvgStream({ ...OPTS, redact: blindRedactor() });
    for (const piece of ["<svg><text>made by Q", "w", "en</text></svg>"]) stream.push(piece);
    expect(stream.toSvg()).toContain(`<text>made by ${REDACTED_TEXT}</text>`);
  });

  it("redacts a name split across tspans: the text element keeps one ??? and no other text", () => {
    const redact = blindRedactor();
    for (const raw of ["<svg><text>Qw<tspan>en</tspan></text></svg>", "<svg><text x='9'>Deep<tspan dx='1'>Seek</tspan> wins</text></svg>"]) {
      const { ops, svg } = run(raw, { redact });
      expect(ops.filter((op) => op.kind === "text").map((op) => op.text)).toEqual([REDACTED_TEXT]);
      expect(svg).not.toMatch(/Qw|en<|Deep|Seek/);
    }
    // Text that spells nothing is left alone.
    expect(run("<svg><text>Hel<tspan>lo</tspan></text></svg>", { redact }).svg).toContain("<text>Hel<tspan>lo</tspan></text>");
  });

  it("redacts a name in one tspan and its version in the next", () => {
    const redact = blindRedactor();
    // Each piece redacted alone would leave "3.5 9B", "Pro", or "Flash" standing next to "???".
    for (const raw of [
      "<svg><text>Qwen<tspan>3.5 9B</tspan></text></svg>",
      "<svg><text>DeepSeek V4 <tspan>Pro</tspan></text></svg>",
      "<svg><text><tspan>GLM</tspan><tspan> 5.3</tspan><tspan> Flash</tspan></text></svg>",
      "<svg><text>drawn by <tspan x='5' dy='20'>gpt</tspan><tspan x='5' dy='20'>-oss-120b</tspan></text></svg>",
    ]) {
      const { ops } = run(raw, { redact });
      expect(ops.filter((op) => op.kind === "text").map((op) => op.text), raw).toEqual([REDACTED_TEXT]);
    }
    // A whole name in one piece keeps the text around it.
    const { svg } = run("<svg><text>by <tspan>Qwen 3.5 9B</tspan> today</text></svg>", { redact });
    expect(svg).toContain(`<text>by <tspan>${REDACTED_TEXT}</tspan> today</text>`);
  });

  it("strips invisible characters that could hide a name from the redactor", () => {
    const redact = blindRedactor();
    // Zero-width space, soft hyphen, word joiner, a bidi override around a reversed name.
    const { ops } = run("<svg><text>Q&#x200B;wen</text><text>Ki&#xAD;mi</text><text>G&#x2060;LM</text><text>&#x202E;newQ&#x202C;</text></svg>", { redact });
    const texts = ops.flatMap((op) => (op.kind === "text" ? [op.text] : []));
    expect(texts).toEqual([REDACTED_TEXT, REDACTED_TEXT, REDACTED_TEXT, "newQ"]);
  });
});

describe("limits", () => {
  it("stops at the element cap and closes the drawing", () => {
    const raw = `<svg><g>${"<circle r='1'/>".repeat(100)}</g></svg>`;
    const stream = new SvgStream({ ...OPTS, limits: { maxElements: 20 } });
    stream.push(raw);
    expect(stream.done).toBe(true);
    expect(stream.stats.limit).toBe("elements");
    expect(stream.stats.elements).toBe(20);
    assertWellFormed(stream.toSvg());
  });

  it("stops at the character cap and closes the drawing", () => {
    const stream = new SvgStream({ ...OPTS, limits: { maxChars: 500 } });
    stream.push("<svg><g>");
    while (!stream.done) stream.push("<circle r='1'/>");
    expect(stream.stats.chars).toBe(500);
    expect(stream.stats.limit).toBe("chars");
    assertWellFormed(stream.toSvg());
  });

  it("drops elements deeper than the depth cap", () => {
    const raw = `<svg>${"<g>".repeat(10)}<circle r='1'/>${"</g>".repeat(10)}<rect width='1' height='1'/></svg>`;
    const { ops, svg } = run(raw, { limits: { maxDepth: 5 } });
    expect(shapes(ops).filter((op) => op.tag === "g")).toHaveLength(4);
    expect(svg).not.toContain("<circle");
    expect(svg).toContain("<rect");
    assertWellFormed(svg);
  });

  it("caps <use> count and the expanded element count", () => {
    const many = run(`<svg><circle id='c' r='1'/>${"<use href='#c'/>".repeat(10)}</svg>`, { limits: { maxUses: 3 } });
    expect(shapes(many.ops).filter((op) => op.tag === "use")).toHaveLength(3);

    // Each level uses the previous one twice: 2^20 elements if nothing stopped it.
    // A shape first: once the chain has used the whole budget, nothing after it is kept.
    let raw = "<svg><rect width='1' height='1'/><defs><circle id='l0' r='1'/>";
    for (let level = 1; level <= 20; level++) raw += `<g id='l${level}'><use href='#l${level - 1}'/><use href='#l${level - 1}'/></g>`;
    raw += "</defs><use href='#l20'/></svg>";
    // Enough <use> elements for the chain, so it is the expanded size that stops it.
    const chain = run(raw, { limits: { maxUses: 64 } });
    let weight = 0;
    const weights = new Map<string, number>();
    // Recompute the expanded size of what was kept.
    const ops = chain.ops.filter((op) => op.kind === "open") as Array<Extract<SvgOp, { kind: "open" }>>;
    const children = new Map<number, number[]>();
    for (const op of ops) if (op.parent !== null) children.set(op.parent, [...(children.get(op.parent) ?? []), op.node]);
    const byNode = new Map(ops.map((op) => [op.node, op]));
    const size = (node: number): number => {
      const op = byNode.get(node)!;
      const own = op.tag === "use" ? weights.get(op.attrs.href.slice(1)) ?? 0 : 0;
      const total = 1 + own + (children.get(node) ?? []).reduce((sum, child) => sum + size(child), 0);
      if (op.attrs.id) weights.set(op.attrs.id, total);
      return total;
    };
    weight = size(0);
    expect(weight).toBeLessThanOrEqual(SVG_LIMITS.maxRenderWeight);
    assertWellFormed(chain.svg);
  });

  it("caps clipPath, mask, and pattern elements", () => {
    const { ops } = run(`<svg><defs>${"<clipPath><rect width='1' height='1'/></clipPath>".repeat(10)}</defs><circle r='1'/></svg>`, {
      limits: { maxContainers: 4 },
    });
    expect(shapes(ops).filter((op) => op.tag === "clipPath")).toHaveLength(4);
  });
});

describe("stats", () => {
  it("counts elements, painted shapes, and drops", () => {
    const { stats } = run(
      "<svg><defs><circle id='a' r='1'/></defs><script>x</script><g><rect width='1' height='1' onclick='x'/><use href='#a'/></g></svg>",
    );
    expect(stats).toMatchObject({ elements: 6, shapes: 2, droppedElements: 1, droppedAttrs: 1, limit: null });
  });
});

describe("streaming", () => {
  it("gives the same ops for any chunking of every fixture", () => {
    for (const { name, raw } of fixtures()) {
      const whole = run(raw, { idPrefix: "fx-a" });
      for (const size of [1, 2, 3, 7, 64]) {
        const stream = new SvgStream({ idPrefix: "fx-a" });
        for (let i = 0; i < raw.length; i += size) stream.push(raw.slice(i, i + size));
        stream.finish();
        expect(stream.ops, `${name} in ${size}-char chunks`).toEqual(whole.ops);
      }
    }
  });

  it("gives the same ops at every split point of the tricky inputs", () => {
    const tricky = [
      "I'll use an <svg> element and close it with </svg>, like this:\n<svg viewBox='0 0 400 400'><circle r='5'/></svg>",
      "Self-closing <svg/> first, then <svg><rect width='1' height='1'/></svg>",
      "<think>Plan: <svg><rect/></svg> maybe</think>\n```svg\n<svg><circle r='2'/></svg>\n```",
      "<svg><!-- a <b> comment --><text><![CDATA[x < y]]> &amp; &#x41;</text><circle r='1'/></svg>",
      "<svg><g><text>Hi <tspan>there</tspan>!</text></g><use href='#a'/><circle id='a' r='3'/><use href='#a'/></svg>",
    ];
    for (const raw of tricky) {
      const whole = JSON.stringify(run(raw).ops);
      expect(JSON.parse(whole).length, raw).toBeGreaterThan(2);
      for (let split = 0; split <= raw.length; split++) {
        const stream = new SvgStream(OPTS);
        stream.push(raw.slice(0, split));
        stream.push(raw.slice(split));
        stream.finish();
        expect(JSON.stringify(stream.ops), `${raw} split at ${split}`).toBe(whole);
      }
    }
  });

  it("draws every fixture", () => {
    for (const { name, raw } of fixtures()) {
      const out = run(raw, { idPrefix: "fx-a" });
      expect(out.hasDrawing, name).toBe(true);
      expect(out.stats.shapes, name).toBeGreaterThan(10);
      assertWellFormed(out.svg);
      assertCleanOps(out.ops, "fx-a");
    }
  });
});

describe("one picture for the crowd and the judge", () => {
  // The browser draws the ops, the judge sees a PNG from resvg. Where the two read a value
  // differently, a drawing could show each a different picture. So only values both read alike pass.

  it("gives an id to the first element that claims it, and to no other", () => {
    const { ops, svg } = run(
      "<svg><linearGradient id='g'><stop offset='0' stop-color='red'/></linearGradient><rect width='10' height='10' fill='url(#g)'/>" +
        "<linearGradient id='g'><stop offset='0' stop-color='blue'/></linearGradient><rect id='g' width='5' height='5'/></svg>",
    );
    const ids = shapes(ops).flatMap((op) => (op.attrs.id ? [op.attrs.id] : []));
    expect(ids).toEqual(["m1-a-0"]);
    expect(svg.match(/id="/g)).toHaveLength(1);
    // The reference made before the second claim still stands, and means the first gradient everywhere.
    expect(svg).toContain('fill="url(#m1-a-0)"');
  });

  it("does not let a second id point a gradient back at itself", () => {
    // resvg resolves a reference to the last element with an id: O -> B -> the second A -> B, without end.
    const { ops } = run(
      "<svg viewBox='0 0 400 400'><rect width='10' height='10'/><linearGradient id='A'><stop offset='0' stop-color='red'/></linearGradient>" +
        "<linearGradient id='B' href='#A'/><linearGradient id='O' href='#B'/><rect width='100' height='100' fill='url(#O)'/><linearGradient id='A' href='#B'/></svg>",
    );
    const gradients = shapes(ops).filter((op) => op.tag === "linearGradient");
    expect(gradients.map((op) => op.attrs.id)).toEqual(["m1-a-0", "m1-a-1", "m1-a-2", undefined]);
    const seen = new Set<string>();
    for (const op of shapes(ops)) {
      if (op.attrs.id) {
        expect(seen.has(op.attrs.id), op.attrs.id).toBe(false);
        seen.add(op.attrs.id);
      }
    }
  });

  it("writes every color in a form both renderers read", () => {
    const cases: Array<[string, string | null]> = [
      ["#abc", "#abc"],
      ["#AABBCCDD", "#AABBCCDD"],
      ["Red", "red"],
      ["SkyBlue", "skyblue"],
      ["transparent", "transparent"],
      ["currentcolor", "currentColor"],
      ["rebeccapurple", "#663399"],
      ["rgb(255, 0, 0)", "rgb(255,0,0)"],
      ["rgb(100% 0% 50%)", "rgb(255,0,128)"],
      ["rgb(0 0 0 / 0)", "rgba(0,0,0,0)"],
      ["rgba(10,20,30,.5)", "rgba(10,20,30,0.5)"],
      ["rgb(255 0 0 / 50%)", "rgba(255,0,0,0.5)"],
      ["hsl(0, 100%, 50%)", "rgb(255,0,0)"],
      ["hsl(120deg 100% 25%)", "rgb(0,128,0)"],
      ["hsla(240, 100%, 50%, 0.25)", "rgba(0,0,255,0.25)"],
      // What the rasterizer cannot read, or reads as something else.
      ["hwb(0 0% 0%)", null],
      ["oklch(0.7 0.1 200)", null],
      ["lab(50% 40 59.5)", null],
      ["Canvas", null],
      ["inherit", null],
      ["initial", null],
      ["zzz", null],
      ["OpenAI", null],
      ["rgb(//evil.example/x)", null],
      ["rgb(1,2)", null],
      ["hsl(1turn 50% 50%)", null],
    ];
    for (const [input, output] of cases) expect(checkColor(input), input).toBe(output);
    const [rect] = shapes(run("<svg><g fill='none'><rect width='1' height='1' fill='zzz' stroke='initial' color='inherit'/></g></svg>").ops).slice(1);
    expect(rect.attrs).toEqual({ width: "1", height: "1" });
    // `none` is a paint, not a color.
    const [circle] = shapes(run("<svg><circle r='1' fill='NONE' stroke='url(#nope) none' color='none'/></svg>").ops);
    expect(circle.attrs).toEqual({ r: "1", fill: "none", stroke: "none" });
  });

  it("takes only each keyword attribute's own words, so no attribute can carry a name", () => {
    for (const [name, spec] of Object.entries(SVG_ATTRS)) {
      if (spec.kind === "keyword") expect(KEYWORD_ATTRS, name).toContain(name);
    }
    const [path] = shapes(
      run(
        "<svg><path d='M0 0L1 1' shape-rendering='gpt-oss-120b' paint-order='Kimi K3' stroke-linecap='ROUND' fill-rule='EvenOdd' font-weight='600'" +
          " text-decoration='underline overline' visibility='zzz' display='contents' stroke-width='inherit' font-size='initial' opacity='unset' x='OpenAI' text-anchor='revert'/></svg>",
      ).ops,
    );
    expect(path.attrs).toEqual({ d: "M0 0L1 1", "stroke-linecap": "round", "fill-rule": "evenodd", "font-weight": "600", "text-decoration": "underline overline" });
  });

  it("keeps the root's pins, whatever the model writes there", () => {
    const attrs = rootAttrs(run("<svg color='inherit' font-size='inherit' display='none' stroke-dasharray='1'><circle r='1'/></svg>").ops);
    expect(attrs).toMatchObject({ color: COLORS.ink, "font-size": "16" });
    expect(attrs).not.toHaveProperty("display");
    expect(attrs).not.toHaveProperty("stroke-dasharray");
  });

  it("drops what the page would override on a nested svg", () => {
    const [inner] = shapes(run("<svg><svg display='none' viewBox='0 0 0.001 0.001' preserveAspectRatio='none' x='5'><circle r='1'/></svg></svg>").ops);
    expect(inner.attrs).toEqual({ x: "5" });
  });
});

describe("numbers have bounds", () => {
  it(`drops any number past ${MAX_NUMBER}`, () => {
    const [circle, rect, line] = shapes(
      run(
        "<svg><circle r='1e30' cx='10001' cy='-10000' stroke-width='3e38'/><rect width='1e999' height='99999999' x='5 20000' opacity='0.5'/>" +
          "<line x2='11em' y2='101%' x1='100%' y1='10em' transform='translate(1e9)'/></svg>",
      ).ops,
    );
    expect(circle.attrs).toEqual({ cy: "-10000" });
    expect(rect.attrs).toEqual({ opacity: "0.5" });
    expect(line.attrs).toEqual({ x1: "100%", y1: "10em" });
  });

  it("bounds a length in user units, whatever unit it is written in", () => {
    const radius = (r: string) => shapes(run(`<svg><circle r='${r}'/></svg>`).ops)[0].attrs.r;
    // 10000in is 960,000 units. One circle that size, with a thick stroke, aborted the rasterizer.
    for (const r of ["10000", "10000px", "7500pt", "625pc", "104in", "264cm", "2645mm", "10em", "100%"]) expect(radius(r), r).toBe(r);
    for (const r of ["10001", "7501pt", "626pc", "105in", "10000in", "265cm", "2646mm", "11em", "101%"]) expect(radius(r), r).toBeUndefined();
    // Units in capitals are nothing to the rasterizer and a length to a browser. `ex` is two different lengths.
    for (const r of ["300PX", "3Em", "5ex", "2rem", "5vw"]) expect(radius(r), r).toBeUndefined();
  });

  it("takes only numbers both renderers read as numbers", () => {
    const attrs = (shape: string) => shapes(run(`<svg>${shape}</svg>`).ops)[0].attrs;
    // "60." is a number to the rasterizer and not to CSS.
    expect(attrs("<rect y='60.' width='100.' height='5' fill-opacity='1.'/>")).toEqual({ height: "5" });
    expect(attrs("<path d='M0 0L100. 0L100 100Z'/>").d).toBe("M0 0L100");
    // Cut after the digits. What is left ends on half a pair, which both renderers leave out.
    expect(attrs("<polygon points='0,0 10,10 20. 5'/>").points).toBe("0,0 10,10 20");
    // An opacity, an offset, or a miter limit is a number or a percentage: a word or a unit is
    // ignored by one renderer and replaced by the other.
    expect(attrs("<rect opacity='0.5' fill-opacity='50%' stroke-opacity='none' stroke-miterlimit='2'/>")).toEqual({ opacity: "0.5", "fill-opacity": "50%", "stroke-miterlimit": "2" });
    expect(attrs("<rect opacity='1px' fill-opacity='auto' stroke-width='-20' width='-5' stroke-miterlimit='100'/>")).toEqual({});
    expect(attrs("<rect stroke-miterlimit='0.5' x='auto' y='inherit' rx='none' stroke-dasharray='none' stroke-width='0'/>")).toEqual({ "stroke-dasharray": "none", "stroke-width": "0" });
    expect(attrs("<text letter-spacing='normal' word-spacing='auto' baseline-shift='super' font-size='larger'>a</text>")).toEqual({ "letter-spacing": "normal", "baseline-shift": "super" });
  });

  it("drops a keyword value CSS would not take", () => {
    const attrs = (shape: string) => shapes(run(`<svg>${shape}</svg>`).ops)[0].attrs;
    expect(attrs("<path paint-order='stroke fill' d='M0 0h5'/>")["paint-order"]).toBe("stroke fill");
    expect(attrs("<path paint-order='fill fill' d='M0 0h5'/>")["paint-order"]).toBeUndefined();
    expect(attrs("<text text-decoration='underline overline'>a</text>")["text-decoration"]).toBe("underline overline");
    expect(attrs("<text text-decoration='none underline' dominant-baseline='text-top'>a</text>")).toEqual({});
    // Hidden to the rasterizer and not to the page, or the other way round.
    expect(attrs("<rect display='none' width='5' height='5'/>")).toEqual({ width: "5", height: "5" });
  });

  it("keeps a color only in a form both renderers read alike", () => {
    const fill = (value: string) => shapes(run(`<svg><rect fill='${value}' width='5' height='5'/></svg>`).ops)[0].attrs.fill;
    expect(fill("hsl(120,100%,50%)")).toBe("rgb(0,255,0)");
    // 320 digits is a number to a pattern and infinity to arithmetic: it used to come out as rgb(255,0,NaN).
    expect(fill(`hsl(${"9".repeat(320)},100%,50%)`)).toBeUndefined();
    expect(fill(`rgb(${"9".repeat(320)},0,0)`)).toBeUndefined();
    // `color` set to itself is the page's text color in a browser and black in the rasterizer.
    expect(rootAttrs(run("<svg color='currentColor'><circle r='1'/></svg>").ops).color).toBe(COLORS.ink);
    expect(rootAttrs(run("<svg style='color: currentColor'><circle r='1'/></svg>").ops).color).toBe(COLORS.ink);
    expect(shapes(run("<svg><g color='currentColor' fill='currentColor'><circle r='1'/></g></svg>").ops)[0].attrs).toEqual({ fill: "currentColor" });
  });

  it("ends path and points data at the first number that is too large", () => {
    const [path, polygon] = shapes(run("<svg><path d='M0 0 L10 10 L1e9 5 L20 20'/><polygon points='0,0 10,10 99999,5 20,20'/></svg>").ops);
    expect(path.attrs.d).toBe("M0 0 L10 10 L");
    expect(polygon.attrs.points).toBe("0,0 10,10");
  });

  it("takes a viewBox between 4 and 10,000 units", () => {
    const box = (attrs: string) => rootAttrs(run(`<svg ${attrs}><circle r='1'/></svg>`).ops).viewBox;
    expect(box("viewBox='0 0 1024 768'")).toBe("0 0 1024 768");
    expect(box("viewBox='0 0 4 4'")).toBe("0 0 4 4");
    // Smaller is a scale past `maxScale` before any transform.
    expect(box("viewBox='0 0 3.9 400'")).toBe("0 0 400 400");
    expect(box("width='2' height='2'")).toBe("0 0 400 400");
    expect(box("viewBox='0 0 0.4 0.4'")).toBe("0 0 400 400");
    expect(box("viewBox='0 0 1e9 1e9'")).toBe("0 0 400 400");
    expect(box("viewBox='-1e9 0 400 400'")).toBe("0 0 400 400");
    expect(box(`width='${"9".repeat(320)}' height='${"9".repeat(320)}'`)).toBe("0 0 400 400");
    expect(box("width='0.5' height='0.5'")).toBe("0 0 400 400");
    expect(box("width='800' height='600'")).toBe("0 0 800 600");
  });

  it("takes an absolute font size up to 1000", () => {
    const sizes = shapes(
      run("<svg><text font-size='40'>a</text><text font-size='12pt'>b</text><text font-size='large'>c</text><text font-size='2em'>d</text><text font-size='150%'>e</text><text font-size='3000'>f</text></svg>").ops,
    ).map((op) => op.attrs["font-size"]);
    // Not a keyword either: `large` is 18 px to a browser and 1.2 times the parent to the rasterizer.
    expect(sizes).toEqual(["40", "12pt", undefined, undefined, undefined, undefined]);
  });

  it("measures how much a transform can enlarge", () => {
    expect(transformScale("translate(5,5) rotate(45)")).toBe(1);
    expect(transformScale("scale(2)")).toBe(2);
    expect(transformScale("scale(2, -30)")).toBe(30);
    expect(transformScale("scale(2) scale(3) translate(9)")).toBe(6);
    expect(transformScale("matrix(3 0 0 4 100 100)")).toBe(5);
    expect(transformScale("skewX(45)")).toBeCloseTo(2);
    expect(transformScale("skewX(90)")).toBeGreaterThan(1_000);
    expect(transformScale("scale(0)")).toBe(0);
  });

  it(`stops transforms from enlarging anything more than ${SVG_LIMITS.maxScale} times in total`, () => {
    // Thirty nested scale(2) is a billion: it aborted the rasterizer.
    const depth = 12;
    const { ops } = run(`<svg viewBox='0 0 400 400'>${"<g transform='scale(2)'>".repeat(depth)}<line x2='400' y2='400' stroke='black'/>${"</g>".repeat(depth)}</svg>`);
    const kept = shapes(ops).filter((op) => op.tag === "g" && op.attrs.transform).length;
    expect(2 ** kept).toBeLessThanOrEqual(SVG_LIMITS.maxScale);
    expect(kept).toBe(6);
    expect(shapes(ops).filter((op) => op.tag === "line")).toHaveLength(1);

    // One big scale, a small viewBox, a matrix: the same budget.
    const single = (inner: string, root = "viewBox='0 0 400 400'") => shapes(run(`<svg ${root}>${inner}</svg>`).ops);
    expect(single("<g transform='scale(100)'><circle r='1'/></g>")[0].attrs.transform).toBe("scale(100)");
    expect(single("<g transform='scale(101)'><circle r='1'/></g>")[0].attrs).toEqual({});
    expect(single("<g transform='matrix(90 0 0 90 0 0)'><circle r='1'/></g>")[0].attrs).toEqual({});
    // A viewBox 40 units wide is a scale of 10 already.
    expect(single("<g transform='scale(11)'><circle r='1'/></g>", "viewBox='0 0 40 40'")[0].attrs).toEqual({});
    expect(single("<g transform='scale(10)'><circle r='1'/></g>", "viewBox='0 0 40 40'")[0].attrs.transform).toBe("scale(10)");
    // The smallest viewBox there is uses all of it: nothing under it may enlarge.
    expect(single("<g transform='scale(1.5)'><circle r='1'/></g>", "viewBox='0 0 4 4'")[0].attrs).toEqual({});
  });

  it("holds a clip to the same scale as the thing it clips", () => {
    // Defined where everything is shrunk, enlarged a thousand times on its own, and applied where things are large.
    const { ops } = run(
      "<svg viewBox='0 0 400 400'><g transform='scale(0.01)'><clipPath id='c' transform='scale(100)'><path transform='scale(100)' d='M0 0h1v1z'/></clipPath></g>" +
        "<g transform='scale(50)'><rect clip-path='url(#c)' width='1' height='1'/></g><rect clip-path='url(#c)' transform='scale(0.01)' width='1' height='1'/></svg>",
    );
    const rects = shapes(ops).filter((op) => op.tag === "rect");
    expect(rects[0].attrs["clip-path"]).toBeUndefined();
    expect(rects[1].attrs["clip-path"]).toBe("url(#m1-a-0)");
  });

  it("does not apply a clip in bounding-box units", () => {
    // Its size is whatever it is applied to, which is not known when the element opens.
    const { ops } = run(
      "<svg><clipPath id='box' clipPathUnits='objectBoundingBox'><rect width='1' height='1'/></clipPath><clipPath id='user'><rect width='50' height='50'/></clipPath>" +
        "<circle r='40' clip-path='url(#box)'/><circle r='40' clip-path='url(#user)'/></svg>",
    );
    const circles = shapes(ops).filter((op) => op.tag === "circle");
    expect(circles.map((op) => op.attrs["clip-path"])).toEqual([undefined, "url(#m1-a-1)"]);
  });

  it("counts the scale a copy brings along", () => {
    const { ops } = run(
      "<svg viewBox='0 0 400 400'><defs><g id='big' transform='scale(10)'><g transform='scale(5)'><circle r='1'/></g></g><g id='small' transform='scale(0.01)'><circle r='1'/></g></defs>" +
        "<use href='#big'/><g transform='scale(4)'><use href='#big'/></g><g transform='scale(90)'><use href='#small'/></g><use href='#big' transform='scale(3)'/></svg>",
    );
    const uses = shapes(ops).filter((op) => op.tag === "use");
    // Alone it is 50 times. Under scale(4) or with its own scale(3) it would pass 100. The small one fits anywhere.
    expect(uses.map((op) => op.attrs.href)).toEqual(["#m1-a-0", "#m1-a-1"]);
  });
});

describe("layers and text have a budget", () => {
  it(`paints at most ${SVG_LIMITS.maxLayers} see-through groups and nested svgs, copies counted`, () => {
    const groups = run(`<svg>${"<g opacity='0.9'><rect width='400' height='400'/></g>".repeat(40)}</svg>`);
    expect(shapes(groups.ops).filter((op) => op.tag === "g" && op.attrs.opacity)).toHaveLength(SVG_LIMITS.maxLayers);
    // Past the budget a group is drawn solid, not dropped.
    expect(shapes(groups.ops).filter((op) => op.tag === "g")).toHaveLength(40);
    // A solid group is no layer. Opacity on a shape is not one either.
    const solid = run(`<svg>${"<g opacity='1'><rect width='4' height='4' opacity='0.5'/></g>".repeat(40)}</svg>`);
    expect(shapes(solid.ops).filter((op) => op.attrs.opacity)).toHaveLength(80);

    const nestedSvg = run(`<svg>${"<svg><rect width='400' height='400'/></svg>".repeat(40)}</svg>`, { limits: { maxContainers: 100 } });
    expect(shapes(nestedSvg.ops).filter((op) => op.tag === "svg")).toHaveLength(SVG_LIMITS.maxLayers);

    const copies = run(`<svg><defs><g id='l' opacity='0.5'><rect width='4' height='4'/></g></defs>${"<use href='#l'/>".repeat(16)}${"<g opacity='0.3'><circle r='1'/></g>".repeat(3)}</svg>`);
    const kept = shapes(copies.ops);
    // The definition is one layer, each copy one more: 15 copies fit, then nothing see-through does.
    expect(kept.filter((op) => op.tag === "use")).toHaveLength(SVG_LIMITS.maxLayers - 1);
    expect(kept.filter((op) => op.tag === "g" && op.attrs.opacity === "0.3")).toHaveLength(0);
  });

  it(`keeps at most ${SVG_LIMITS.maxTextTotal} characters of text in a drawing, copies counted`, () => {
    const many = run(`<svg>${`<text>${"W".repeat(100)}</text>`.repeat(10)}</svg>`);
    const text = many.ops.flatMap((op) => (op.kind === "text" ? [op.text] : [])).join("");
    expect(text).toHaveLength(SVG_LIMITS.maxTextTotal);

    const copied = run(`<svg><defs><text id='t'>${"W".repeat(150)}</text></defs>${"<use href='#t'/>".repeat(8)}</svg>`);
    // 150 in the definition, 150 for each copy: one copy fits in 400, the second does not.
    expect(shapes(copied.ops).filter((op) => op.tag === "use")).toHaveLength(1);
  });
});
