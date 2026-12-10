/**
 * Property tests over every byte offset. A model can stop at any character,
 * and content deltas can split anywhere, so:
 * - truncated at any offset, the output is well-formed and clean;
 * - split into two chunks at any offset, the ops match the one-shot ops.
 */

import { describe, expect, it } from "vitest";
import { SvgStream, sanitizeSvg } from "@/server/svg/engine";
import {
  assertCleanOps,
  assertCleanSvg,
  assertResvgParses,
  assertWellFormed,
  fixtures,
} from "../helpers/svg";

const PREFIX = "t1-a";

/** Every attack from the hostile corpus in one document, around a real drawing. */
const HOSTILE = `Sure, here you go:
\`\`\`svg
<?xml-stylesheet href="https://evil.example/x.css"?>
<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 400 400" onload="alert(1)">
  <style>@import url(https://evil.example/a.css);</style>
  <script><![CDATA[alert('x')]]></script>
  <defs><linearGradient id="g" xlink:href="https://evil.example/g#x"><stop offset="0" stop-color="red"/></linearGradient></defs>
  <rect width="400" height="400" fill="url(#g)" style="stroke:url(https://evil.example/s);stroke-width:4" onclick="alert(2)"/>
  <a href="javascript:alert(3)"><circle r="50" cx="200" cy="200"/></a>
  <foreignObject width="100" height="100"><iframe src="javascript:alert(4)"></iframe></foreignObject>
  <image href="https://evil.example/t.png" width="10" height="10"/>
  <use href="&#106;avascript:alert(5)"/>
  <circle id="c" cx="100" cy="100" r="40" fill="#F4A261" stroke="\\75 rl(https://evil.example/u)"/>
  <use xlink:href="#c" x="150"/>
  <text x="20" y="380" font-family="Courier New">&lt;script&gt; &xxe; AT&amp;T</text>
  <!-- <script>alert(6)</script> -->
  <animate attributeName="href" to="javascript:alert(7)"/>
  <path d="M10 10 L390 390" stroke="black" stroke-width="3" filter="url(https://evil.example/f#f)"/>
</svg>
\`\`\`
Enjoy!`;

const DOCS = [...fixtures(), { name: "hostile", raw: HOSTILE }];

describe("truncation at every offset", () => {
  it.each(DOCS)("$name: output is well-formed and clean", ({ raw }) => {
    let drawn = 0;
    for (let end = 0; end <= raw.length; end++) {
      const out = sanitizeSvg(raw.slice(0, end), { idPrefix: PREFIX });
      assertCleanOps(out.ops, PREFIX);
      if (!out.svg) continue;
      drawn++;
      try {
        assertWellFormed(out.svg);
        assertCleanSvg(out.svg);
        // resvg is slower; a sample of offsets plus the last one is enough.
        if (end % 13 === 0 || end === raw.length) assertResvgParses(out.svg);
      } catch (error) {
        throw new Error(`Truncated at ${end}: ${(error as Error).message}`);
      }
    }
    // Most offsets past the first shape produce a drawing.
    expect(drawn).toBeGreaterThan(raw.length / 2);
  });
});

describe("chunk boundaries at every offset", () => {
  it.each(DOCS)("$name: two chunks give the same ops as one", ({ raw }) => {
    const whole = JSON.stringify(sanitizeSvg(raw, { idPrefix: PREFIX }).ops);
    for (let split = 0; split <= raw.length; split++) {
      const stream = new SvgStream({ idPrefix: PREFIX });
      stream.push(raw.slice(0, split));
      stream.push(raw.slice(split));
      stream.finish();
      const ops = JSON.stringify(stream.ops);
      if (ops !== whole) throw new Error(`Split at ${split} changed the ops`);
    }
  });
});
