/**
 * Hostile model output. Every case must come out clean: allowlisted tags and
 * attributes only, no script, no event handler, nothing that loads from
 * outside the drawing, well-formed XML that resvg parses. Most cases also
 * check that the harmless part of the drawing survives.
 */

import { describe, expect, it } from "vitest";
import { SVG_LIMITS } from "@config/arena";
import { SvgStream, sanitizeSvg } from "@/server/svg/engine";
import { renderPixels } from "@/server/svg/raster";
import { blindRedactor } from "@/server/svg/redact";
import { assertCleanOps, assertCleanSvg, assertResvgParses, assertWellFormed } from "../helpers/svg";

const PREFIX = "h1-b";

function clean(raw: string) {
  const out = sanitizeSvg(raw, { idPrefix: PREFIX, redact: blindRedactor() });
  assertCleanOps(out.ops, PREFIX);
  if (out.svg) {
    assertWellFormed(out.svg);
    assertCleanSvg(out.svg);
    assertResvgParses(out.svg);
  }
  return out;
}

/** A shape that should survive next to each attack, so a case cannot pass by dropping everything. */
const KEEP = '<rect id="keep" width="10" height="10" fill="#123456"/>';

function wrap(body: string, rootAttrs = ""): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"${rootAttrs}>${KEEP}${body}</svg>`;
}

const CASES: Array<[string, string]> = [
  // Script
  ["script element", wrap("<script>alert(1)</script>")],
  ["script with CDATA", wrap("<script><![CDATA[alert(document.cookie)]]></script>")],
  ["script inside a group", wrap("<g><circle r='1'/><script type='text/javascript'>fetch('//x')</script></g>")],
  ["uppercase SCRIPT", wrap("<SCRIPT>alert(1)</SCRIPT>")],
  ["namespaced script", wrap("<svg:script>alert(1)</svg:script><html:script>alert(1)</html:script>")],
  ["xhtml script", wrap('<script xmlns="http://www.w3.org/1999/xhtml">alert(1)</script>')],
  ["script in a title", wrap("<title>hi<script>alert(1)</script></title>")],
  // Event handlers
  ["onload on the root", wrap("", ' onload="alert(1)"')],
  ["handlers on shapes", wrap("<circle r='5' onclick='alert(1)' onmouseover=\"alert(2)\" OnLoad='alert(3)' onfocusin='x'/>")],
  ["handler via animation", wrap("<circle r='5'><set attributeName='onclick' to='alert(1)'/><animate onbegin='alert(1)' attributeName='r' to='9'/></circle>")],
  // Links and hrefs
  ["javascript link", wrap("<a href='javascript:alert(1)'><circle r='20'/></a>")],
  ["xlink javascript link", wrap("<a xlink:href='javascript:alert(1)' xmlns:xlink='http://www.w3.org/1999/xlink'><text>click</text></a>")],
  ["entity-encoded javascript href", wrap("<use href='&#106;avascript:alert(1)'/><use href='&#x6A;avascript&#58;alert(1)'/>")],
  ["javascript on use", wrap("<use xlink:href='javascript:alert(1)#x'/>")],
  ["external use", wrap("<use href='https://evil.example/sprite.svg#icon'/><use xlink:href='//evil.example/a.svg#b'/>")],
  ["data use", wrap("<use href='data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=#a'/>")],
  ["external gradient template", wrap("<linearGradient id='g' href='https://evil.example/g.svg#x'/><rect fill='url(#g)' width='5' height='5'/>")],
  // External images and embedded documents
  ["external image", wrap("<image href='https://evil.example/track.png' width='10' height='10'/>")],
  ["data image", wrap("<image xlink:href='data:image/png;base64,iVBORw0KGgo=' width='10' height='10'/>")],
  ["feImage filter", wrap("<filter id='f'><feImage href='https://evil.example/x.png'/></filter><rect filter='url(#f)' width='5' height='5'/>")],
  ["foreignObject", wrap("<foreignObject width='400' height='400'><div xmlns='http://www.w3.org/1999/xhtml'><img src='x' onerror='alert(1)'/><iframe src='javascript:alert(1)'></iframe></div></foreignObject>")],
  ["iframe, embed, object", wrap("<iframe src='https://evil.example'/><embed src='x.swf'/><object data='x.pdf'/>")],
  // CSS url() and friends
  ["style url to a host", wrap("<rect width='5' height='5' style='fill: url(https://evil.example/x.svg#p)'/>")],
  ["fill url to a host", wrap("<rect width='5' height='5' fill='url(https://evil.example/x.svg#p)' stroke='url(//evil.example/a#b)'/>")],
  ["quoted external url", wrap("<rect width='5' height='5' fill=\"url('http://evil.example/#a')\"/>")],
  ["uppercase URL", wrap("<rect width='5' height='5' fill='URL(http://evil.example/a)'/>")],
  ["escaped url in an attribute", wrap("<rect width='5' height='5' fill='\\75 rl(http://evil.example/a)' stroke='u\\rl(http://evil.example/b)'/>")],
  ["escaped url in style", wrap("<rect width='5' height='5' style='fill: \\75 rl(http://evil.example/a)'/>")],
  ["comment-split url in style", wrap("<rect width='5' height='5' style='fill: ur/**/l(http://evil.example/a)'/>")],
  ["url with a host before the hash", wrap("<rect width='5' height='5' fill='url(http://evil.example#a)' mask='url(x.svg#m)' clip-path='url(http://e.example/#c)'/>")],
  ["expression and bindings", wrap("<rect width='5' height='5' style='width: expression(alert(1)); behavior: url(x.htc); -moz-binding: url(x.xml#xss)'/>")],
  ["style element with import", wrap("<style>@import url(https://evil.example/x.css); rect { fill: url(https://evil.example/y) }</style>")],
  ["filter and marker attributes", wrap("<path d='M0 0L9 9' filter='url(https://evil.example/f.svg#f)' marker-start='url(https://evil.example/m.svg#m)' cursor='url(https://evil.example/c.cur), auto'/>")],
  ["two urls in one value", wrap("<linearGradient id='g'/><rect width='5' height='5' fill='url(#g) url(https://evil.example/a)'/>")],
  ["url in a non-paint attribute", wrap("<rect width='url(#a)' height='5' transform='url(#a)'/>")],
  // XML tricks
  ["external entity", '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>' + wrap("<text>&xxe;</text>")],
  [
    "billion laughs",
    '<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;"><!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">]>' +
      wrap("<text>&lol3;</text>"),
  ],
  ["doctype inside the root", wrap('<!DOCTYPE svg [<!ENTITY a "b">]><text>&a;</text>')],
  ["stylesheet processing instruction", '<?xml-stylesheet href="https://evil.example/x.css"?>' + wrap("<?xml-stylesheet href='y.css'?>")],
  ["comments", wrap("<!-- <script>alert(1)</script> --><circle r='2'/><!-- --><!---->")],
  ["CDATA outside text", wrap("<![CDATA[<script>alert(1)</script>]]>")],
  ["escaped markup in text", wrap("<text>&lt;script&gt;alert(1)&lt;/script&gt; &lt;img src=x onerror=alert(1)&gt;</text>")],
  ["xml:base and namespace tricks", wrap("<g xml:base='https://evil.example/' xmlns='http://www.w3.org/1999/xhtml'><circle r='1'/></g>", ' xmlns:xlink="javascript:alert(1)"')],
  ["quote breaking", wrap("<rect width='5' height='5' fill='red\" onload=\"alert(1)'/>")],
  ["attribute name tricks", wrap("<rect width='5' height='5' __proto__='x' constructor='y' hasOwnProperty='z'/>")],
  ["class and ids that match the app", wrap("<g class='fixed inset-0 z-50' id='__next'><circle id='booth' r='1'/></g>")],
  // Characters
  ["control characters and nulls", wrap("<text x='1\u0000' fill='red\u0007'>a\u0000b\u0001c\u001Fd\u007F\u0085</text>")],
  ["lone surrogates", wrap("<text font-family='x\uD800'>a\uD800b\uDFFFc</text>")],
  ["xml non-characters", wrap("<text>a￾b￿c</text>")],
  // Recursion through url() references
  ["self-referencing pattern", wrap("<pattern id='p' width='10' height='10'><rect width='5' height='5' fill='url(#p)'/></pattern><rect width='100' height='100' fill='url(#p)'/>")],
  ["mutually referencing patterns", wrap("<pattern id='p1' width='4' height='4'><rect width='4' height='4' fill='url(#p2)'/></pattern><pattern id='p2' width='4' height='4'><rect width='4' height='4' fill='url(#p1)'/></pattern><rect width='100' height='100' fill='url(#p1)'/>")],
  ["self-referencing mask and clip", wrap("<mask id='m'><rect width='9' height='9' mask='url(#m)' fill='white'/></mask><clipPath id='c'><rect width='9' height='9' clip-path='url(#c)'/></clipPath><rect width='99' height='99' mask='url(#m)' clip-path='url(#c)'/>")],
  ["tiny pattern tile", wrap("<pattern id='t' width='0.001' height='0.001' patternUnits='userSpaceOnUse'><rect width='0.001' height='0.001'/></pattern><rect width='400' height='400' fill='url(#t)'/>")],
  // From the adversarial review: tricks the checks already stopped, now pinned by a test.
  ["CSS escape in a paint attribute", wrap("<rect width='5' height='5' fill='u\\72l(http://evil.example/x)' stroke='\\75rl(http://evil.example/y)'/>")],
  ["CSS escape in style", wrap("<rect width='5' height='5' style='fill:u\\72l(http://evil.example/x)'/>")],
  ["entity-encoded references", wrap("<defs><linearGradient id='a'><stop offset='0' stop-color='red'/></linearGradient></defs><rect width='5' height='5' stroke='url(&#35;a)'/><use href='&#35;keep'/>")],
  ["href in odd cases and spacing", wrap("<use XLINK:href='#keep'/><use HREF='#keep' x='1'/><use href=' #keep ' x='2'/>")],
  ["one attribute in two cases", wrap("<rect width='5' height='5' fill='red' FILL='url(http://evil.example/x)'/>")],
  ["CSS functions as paint", wrap("<rect width='5' height='5' fill='var(--x)' stroke='image-set(url(http://evil.example/a.png) 1x)'/><rect width='5' height='5' fill='env(x)' stroke='rgb(from url(http://evil.example/x) r g b)'/>")],
  ["style properties that load or point", wrap("<rect width='5' height='5' style='filter:url(#f);cursor:url(http://evil.example/c),auto;marker-start:url(#m);mask:url(#m)'/>")],
  ["the other side's ids", wrap("<rect width='5' height='5' fill='url(#h1-a-0)' clip-path='url(#h1-a-1)'/><use href='#h1-a-0'/>")],
  ["numbers out of range", wrap("<circle r='1e309' cx='NaN' opacity='Infinity'/><g transform='matrix(0 0 0 0 0 0)'><rect width='5' height='5'/></g><svg viewBox='0 0 1e-300 1e-300'><rect width='5' height='5'/></svg>")],
];

describe("hostile model output", () => {
  it.each(CASES)("%s", (_name, raw) => {
    const out = clean(raw);
    expect(out.hasDrawing).toBe(true);
    expect(out.svg).toContain('fill="#123456"');
    // Text content is escaped and inert, so only the markup is checked here.
    const markup = out.svg.replace(/>[^<]*</g, "><");
    expect(markup).not.toMatch(/alert|evil|passwd|lol|\.htc|onerror/i);
  });

  it("never expands entities", () => {
    expect(clean(CASES.find(([name]) => name === "billion laughs")![1]).svg).toContain("<text>&amp;lol3;</text>");
    expect(clean(CASES.find(([name]) => name === "external entity")![1]).svg).toContain("<text>&amp;xxe;</text>");
  });

  it("never points at the other side's ids: a forged reference paints nothing", () => {
    const { svg } = clean(CASES.find(([name]) => name === "the other side's ids")![1]);
    expect(svg).not.toContain("h1-a");
    expect(svg).toContain('fill="none"');
    expect(svg).not.toContain("<use");
  });

  it("keeps the clean value when an attribute comes twice in two cases", () => {
    const { svg } = clean(CASES.find(([name]) => name === "one attribute in two cases")![1]);
    expect(svg).toContain('<rect width="5" height="5" fill="red"/>');
  });

  it("namespaces the app-looking ids", () => {
    const { svg } = clean(wrap("<g id='__next'><circle id='booth' r='1'/></g>"));
    expect(svg).not.toContain("__next");
    expect(svg).not.toContain('"booth"');
  });

  it("does not let attribute names touch Object.prototype", () => {
    clean(wrap("<rect width='5' height='5' __proto__='polluted' constructor='x'/>"));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty("width");
  });

  it("keeps escaped markup in text as text", () => {
    const { svg } = clean(wrap("<text>&lt;b&gt;bold&lt;/b&gt;</text>"));
    expect(svg).toContain("<text>&lt;b&gt;bold&lt;/b&gt;</text>");
  });

  it("caps oversized output and stays fast", () => {
    const started = performance.now();
    const stream = new SvgStream({ idPrefix: PREFIX });
    stream.push("<svg viewBox='0 0 400 400'>");
    const shape = "<circle cx='10' cy='10' r='5' fill='red'/>";
    for (let i = 0; i < 50_000 && !stream.done; i++) stream.push(shape);
    stream.finish();
    const svg = stream.toSvg();
    expect(stream.stats.elements).toBeLessThanOrEqual(600);
    expect(svg.length).toBeLessThan(200_000);
    assertWellFormed(svg);
    assertResvgParses(svg);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("stops reading at the character cap even when no element closes", () => {
    const stream = new SvgStream({ idPrefix: PREFIX });
    stream.push("<svg><circle r='1'/><text>");
    const filler = "a".repeat(10_000);
    let pushes = 0;
    while (!stream.done && pushes < 1_000) {
      stream.push(filler);
      pushes++;
    }
    expect(stream.done).toBe(true);
    expect(stream.stats.limit).toBe("chars");
    expect(stream.stats.chars).toBe(SVG_LIMITS.maxChars);
    assertWellFormed(stream.toSvg());
  });

  it("survives 7,000 false starts in one piece", () => {
    const out = clean(`${"<svg/>".repeat(5_000)}${"<svg></svg> ".repeat(2_000)}<svg>${KEEP}</svg>`);
    expect(out.hasDrawing).toBe(true);
    expect(out.svg).toContain('fill="#123456"');
  });

  it("survives 5,000 levels of nesting", () => {
    const raw = `<svg>${"<g>".repeat(5_000)}<circle r='1'/>${"</g>".repeat(5_000)}${KEEP}</svg>`;
    const out = clean(raw);
    expect(out.svg).toContain('fill="#123456"');
    expect(out.svg).not.toContain("<circle");
  });

  it("survives deep nesting that never closes", () => {
    const out = clean(`<svg>${KEEP}${"<g>".repeat(20_000)}<circle r='1'/>`);
    expect(out.hasDrawing).toBe(true);
  });

  it("cuts a 40 KB path to the path cap", () => {
    const d = "M0 0" + " L1 2".repeat(8_000);
    const out = clean(wrap(`<path d='${d}'/>`));
    const path = out.ops.find((op) => op.kind === "open" && op.tag === "path");
    if (path?.kind !== "open") throw new Error("The path was dropped");
    expect(path.attrs.d.length).toBeLessThanOrEqual(SVG_LIMITS.maxPathChars);
    expect(path.attrs.d.length).toBeGreaterThan(SVG_LIMITS.maxPathChars - 100);
  });

  it("drops a path whose tag is still open at the character cap", () => {
    const d = "M0 0" + " L1 2".repeat(40_000);
    const out = clean(wrap(`<path d='${d}'/>`));
    expect(out.ops.some((op) => op.kind === "open" && op.tag === "path")).toBe(false);
    expect(out.stats.limit).toBe("chars");
  });

  it("keeps an exponential <use> chain small enough to render quickly", () => {
    let raw = `<svg>${KEEP}<defs><path id='l0' d='M0 0L400 400'/>`;
    for (let level = 1; level <= 30; level++) {
      raw += `<g id='l${level}'>${`<use href='#l${level - 1}'/>`.repeat(10)}</g>`;
    }
    raw += "</defs><use href='#l30'/></svg>";
    const out = clean(raw);
    const started = performance.now();
    renderPixels(out.svg);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("renders recursive url() references without hanging", () => {
    for (const name of ["self-referencing pattern", "mutually referencing patterns", "self-referencing mask and clip", "tiny pattern tile"]) {
      const raw = CASES.find(([caseName]) => caseName === name)![1];
      const started = performance.now();
      renderPixels(clean(raw).svg);
      expect(performance.now() - started, name).toBeLessThan(2_000);
    }
  });
});
