/**
 * Drawings that attack the renderers' work rather than their safety: a
 * few hundred characters that crash resvg, ask it for gigabytes, or take
 * seconds in resvg and the browser. Found by an adversarial review of the
 * engine; each generator rebuilds one of its inputs.
 */

/** Survives next to each attack, so a case cannot pass by dropping everything. */
export const MARK = '<rect width="10" height="10" fill="#123456"/>';

/** A whole drawing. The namespace lets resvg parse the raw text too, for tests that skip the engine. */
export function wrapDrawing(body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">${MARK}${body}</svg>`;
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(65 + i));

/** A -> B -> C -> A through `clip-path`, `mask`, or a pattern fill, then a shape that uses A. Three or more crashed resvg. */
export function referenceCycle(kind: "clipPath" | "mask" | "pattern", length = 3): string {
  const names = ids(length);
  const ref = (id: string) => (kind === "clipPath" ? `clip-path="url(#${id})"` : kind === "mask" ? `mask="url(#${id})"` : `fill="url(#${id})"`);
  const open = (id: string) => (kind === "pattern" ? `<pattern id="${id}" width="10" height="10" patternUnits="userSpaceOnUse">` : `<${kind} id="${id}">`);
  const body = names.map((id, i) => `${open(id)}<rect width="400" height="400" fill="white" ${ref(names[(i + 1) % length])}/></${kind}>`).join("");
  return wrapDrawing(`${body}<rect width="400" height="400" ${ref(names[0])}/>`);
}

/** A mask filled with a pattern whose rect is masked by the mask. Crashed resvg. */
export const MASK_PATTERN_CYCLE = wrapDrawing(
  '<mask id="M"><rect width="400" height="400" fill="url(#P)"/></mask><pattern id="P" width="10" height="10" patternUnits="userSpaceOnUse"><rect width="10" height="10" mask="url(#M)"/></pattern><rect width="400" height="400" mask="url(#M)"/>',
);

/** A pattern that inherits from a pattern that fills with the first. Crashed resvg. */
export const PATTERN_HREF_CYCLE = wrapDrawing(
  '<pattern id="A" width="10" height="10"><rect width="10" height="10" fill="url(#B)"/></pattern><pattern id="B" href="#A"/><rect width="400" height="400" fill="url(#B)"/>',
);

/** A clipped rect whose clipPath draws the rect again. */
export const CLIP_USE_CYCLE = wrapDrawing('<rect id="R" width="100" height="100" fill="red" clip-path="url(#C)"/><clipPath id="C"><use href="#R"/></clipPath>');

/** A 50,000-unit pattern tile: resvg asked for 40 GB at 800 px. */
export const HUGE_PATTERN = wrapDrawing(
  '<pattern id="p" patternUnits="userSpaceOnUse" width="50000" height="50000"><rect width="10" height="10" fill="red"/></pattern><rect width="400" height="400" fill="url(#p)"/>',
);

/** Level k holds `fanout` shapes clipped, masked, or filled by level k - 1: the work doubles per level. */
export function nested(kind: "clipPath" | "mask" | "pattern", levels: number, fanout = 2): string {
  const ref = (k: number) => (kind === "clipPath" ? `clip-path="url(#c${k})"` : kind === "mask" ? `mask="url(#c${k})"` : `fill="url(#c${k})"`);
  const open = (k: number) => (kind === "pattern" ? `<pattern id="c${k}" width="400" height="400" patternUnits="userSpaceOnUse">` : `<${kind} id="c${k}">`);
  let defs = `${open(0)}<rect width="400" height="400" fill="white"/></${kind}>`;
  for (let k = 1; k <= levels; k++) {
    const shapes = Array.from({ length: fanout }, (_, i) => `<rect x="${i}" width="400" height="400" fill="white" ${ref(k - 1)}/>`).join("");
    defs += `${open(k)}${shapes}</${kind}>`;
  }
  return wrapDrawing(`<defs>${defs}</defs><rect width="400" height="400" ${ref(levels)}/>`);
}

/**
 * A zigzag path with a tiny dash pattern, drawn once and copied `uses`
 * times. 250 segments of 566 units at 0.5 + 0.5 is about 140,000 dashes
 * per copy.
 */
export function dashedZigzag(segments = 250, dash = "0.5", uses = 10): string {
  const d = `M0 0${"L400 400L0 0".repeat(Math.ceil(segments / 2))}`;
  const copies = Array.from({ length: uses }, (_, i) => `<use href="#z" x="${i}"/>`).join("");
  return wrapDrawing(`<defs><path id="z" d="${d}" fill="none" stroke="black" stroke-dasharray="${dash}"/></defs>${copies}`);
}
