/**
 * Ops to a clean SVG string: the form that is rasterized, stored, and
 * shared. The engine only emits allowlisted names, but the serializer checks
 * tag and attribute names again and escapes every value, so its output is
 * well-formed XML whatever ops it is given. Elements left open are closed.
 */

import type { SvgOp } from "@/shared/protocol";
import { SVG_CANVAS, isSvgAttr, isSvgTag, type SvgTag } from "@/shared/svg-schema";
import { stripBadChars } from "./values";

const SVG_NS = "http://www.w3.org/2000/svg";

/** The root's size is set here, not by the model. */
const ROOT_RESERVED = new Set(["xmlns", "width", "height"]);

function escapeText(value: string): string {
  return stripBadChars(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(value: string): string {
  return escapeText(value).replace(/"/g, "&quot;");
}

function writeAttrs(attrs: Record<string, string>, skip?: ReadonlySet<string>): string {
  let out = "";
  for (const [name, value] of Object.entries(attrs)) {
    if (!isSvgAttr(name) || skip?.has(name)) continue;
    out += ` ${name}="${escapeAttr(value)}"`;
  }
  return out;
}

/** Builds the SVG string from ops. Returns an empty string when there is no root. */
export function serializeOps(ops: readonly SvgOp[]): string {
  let out = "";
  const stack: Array<{ node: number; tag: SvgTag }> = [];
  /** Nodes left out (bad tag or no parent), so their children are left out too. */
  const skipped = new Set<number>();
  let rootWritten = false;

  const closeTop = () => {
    const top = stack.pop();
    if (top) out += `</${top.tag}>`;
  };

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.kind === "open") {
      if (op.parent !== null && skipped.has(op.parent)) {
        skipped.add(op.node);
        continue;
      }
      if (!isSvgTag(op.tag)) {
        skipped.add(op.node);
        continue;
      }
      if (op.parent === null) {
        // One root only, and it must be an svg element.
        if (rootWritten || op.tag !== "svg") {
          skipped.add(op.node);
          continue;
        }
        rootWritten = true;
        out += `<svg xmlns="${SVG_NS}" width="${SVG_CANVAS}" height="${SVG_CANVAS}"${writeAttrs(op.attrs, ROOT_RESERVED)}`;
      } else {
        // Close anything the stream left open between this element and its parent.
        const parentAt = stack.findIndex((entry) => entry.node === op.parent);
        if (parentAt === -1) {
          skipped.add(op.node);
          continue;
        }
        while (stack.length > parentAt + 1) closeTop();
        out += `<${op.tag}${writeAttrs(op.attrs)}`;
      }
      const next = ops[i + 1];
      if (next && next.kind === "close" && next.node === op.node) {
        out += "/>";
        i++;
      } else {
        out += ">";
        stack.push({ node: op.node, tag: op.tag });
      }
    } else if (op.kind === "text") {
      if (stack.at(-1)?.node === op.node) out += escapeText(op.text);
    } else {
      const at = stack.findIndex((entry) => entry.node === op.node);
      if (at !== -1) while (stack.length > at) closeTop();
    }
  }
  while (stack.length > 0) closeTop();
  return rootWritten ? out : "";
}
