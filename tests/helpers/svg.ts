/**
 * Checks shared by the SVG engine tests.
 */

import fs from "node:fs";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";
import type { SvgOp } from "@/shared/protocol";
import { HREF_TAGS, SVG_ATTRS, isSvgAttr, isSvgTag } from "@/shared/svg-schema";

export const FIXTURE_DIR = path.resolve(__dirname, "../fixtures/svg");

export function fixtures(): Array<{ name: string; raw: string }> {
  return fs
    .readdirSync(FIXTURE_DIR)
    .filter((file) => file.endsWith(".txt"))
    .sort()
    .map((file) => ({ name: path.basename(file, ".txt"), raw: fs.readFileSync(path.join(FIXTURE_DIR, file), "utf8") }));
}

const ENTITY = /&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/y;

function checkEscapes(text: string, where: string): void {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "&") {
      ENTITY.lastIndex = i;
      if (!ENTITY.test(text)) throw new Error(`Bare & in ${where}: ${JSON.stringify(text.slice(i, i + 12))}`);
    }
  }
}

/**
 * A strict well-formedness check for serializer output: tags balance, one
 * root svg element, quoted attributes, no duplicate attributes, every `&`
 * starts an entity, no raw `<` or `>` in text or values, nothing outside the
 * root, no comments, declarations, or processing instructions.
 */
export function assertWellFormed(svg: string): void {
  const token = /<\/([A-Za-z][\w-]*)>|<([A-Za-z][\w-]*)((?:\s+[A-Za-z_:][\w:.-]*="[^"<>]*")*)\s*(\/?)>|([^<>]+)/y;
  const attrRe = /\s+([A-Za-z_:][\w:.-]*)="([^"<>]*)"/g;
  const stack: string[] = [];
  let roots = 0;
  let pos = 0;
  while (pos < svg.length) {
    token.lastIndex = pos;
    const match = token.exec(svg);
    if (!match) throw new Error(`Malformed XML at ${pos}: ${JSON.stringify(svg.slice(pos, pos + 40))}`);
    pos = token.lastIndex;
    const [, closeName, openName, attrs, selfClose, text] = match;
    if (closeName) {
      const top = stack.pop();
      if (top !== closeName) throw new Error(`</${closeName}> closes <${top}>`);
    } else if (openName) {
      if (stack.length === 0) {
        roots++;
        if (roots > 1 || openName !== "svg") throw new Error(`Bad root <${openName}>`);
      }
      const seen = new Set<string>();
      for (const [, name, value] of attrs.matchAll(attrRe)) {
        if (seen.has(name)) throw new Error(`Duplicate attribute ${name} on <${openName}>`);
        seen.add(name);
        checkEscapes(value, `${openName}@${name}`);
      }
      if (!selfClose) stack.push(openName);
    } else if (text !== undefined) {
      if (stack.length === 0) throw new Error(`Text outside the root: ${JSON.stringify(text.slice(0, 40))}`);
      checkEscapes(text, "text");
    }
  }
  if (stack.length > 0) throw new Error(`Unclosed: ${stack.join(" > ")}`);
  if (roots !== 1) throw new Error("No root element");
}

/** resvg must parse it. resvg is strict XML, so this is a second opinion on well-formedness. */
export function assertResvgParses(svg: string): void {
  new Resvg(svg, { font: { loadSystemFonts: false }, logLevel: "off" });
}

const URL_RE = /url\(/gi;

/**
 * Every op is on the allowlist, every id and reference is namespaced with
 * `prefix`, and no value can reach outside the drawing.
 */
export function assertCleanOps(ops: readonly SvgOp[], prefix: string): void {
  const ownId = new RegExp(`^${prefix}-\\d+$`);
  const ownUrl = new RegExp(`^url\\(#${prefix}-\\d+\\)(?: \\S+)?$`);
  for (const op of ops) {
    if (op.kind !== "open") continue;
    if (!isSvgTag(op.tag)) throw new Error(`Tag not allowed: ${op.tag}`);
    for (const [name, value] of Object.entries(op.attrs)) {
      if (!isSvgAttr(name)) throw new Error(`Attribute not allowed: ${name} on ${op.tag}`);
      if (/[<>\\]/.test(value)) throw new Error(`Bad character in ${name}=${JSON.stringify(value)}`);
      if (/javascript|data:|https?:|\/\/|expression|@import|\/\*/i.test(value)) {
        throw new Error(`Suspicious value ${name}=${JSON.stringify(value)}`);
      }
      if (name === "id" && !ownId.test(value)) throw new Error(`id not namespaced: ${value}`);
      if (name === "href") {
        if (!HREF_TAGS.has(op.tag)) throw new Error(`href on ${op.tag}`);
        if (!ownId.test(value.slice(1)) || value[0] !== "#") throw new Error(`href not local: ${value}`);
      }
      const urls = value.match(URL_RE)?.length ?? 0;
      if (urls > 1) throw new Error(`Several url() in ${name}=${value}`);
      if (urls === 1 && !ownUrl.test(value)) throw new Error(`url() not local: ${name}=${value}`);
      if (urls === 1 && !["paint", "ref"].includes(SVG_ATTRS[name].kind)) throw new Error(`url() in ${name}`);
    }
  }
}

/** Substrings that must never appear in serialized output, any case. The SVG namespace is removed first. */
const FORBIDDEN = [
  "<script",
  "javascript",
  "vbscript",
  "data:",
  "http:",
  "https:",
  "//",
  "foreignobject",
  "<image",
  "<iframe",
  "<embed",
  "<object",
  "<a ",
  "<a>",
  "<animate",
  "<set",
  "<style",
  "<filter",
  "<fe",
  "<!",
  "<?",
  "expression(",
  "@import",
  "-moz-binding",
  "behavior",
  " class=",
  " style=",
  "xlink:",
];

/** Checks the markup only: escaped text content is inert, whatever it says. */
export function assertCleanSvg(svg: string): void {
  const markup = svg
    .replace(' xmlns="http://www.w3.org/2000/svg"', "")
    .replace(/>[^<]*</g, "><")
    .toLowerCase();
  for (const bad of FORBIDDEN) {
    if (markup.includes(bad)) throw new Error(`Output contains ${JSON.stringify(bad)}: ${svg.slice(0, 300)}`);
  }
  if (/\son[a-z]+\s*=/.test(markup)) throw new Error(`Output has an event handler: ${svg.slice(0, 300)}`);
}
