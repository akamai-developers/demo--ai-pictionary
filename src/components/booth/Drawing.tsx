"use client";

import { createContext, createElement, memo, useContext, type ReactNode } from "react";
import type { DrawChild, DrawElement } from "@/client/drawing-tree";
import type { Ink } from "./pen";

const noop = () => undefined;
const settledInk: Ink = { stroke: noop, fade: noop };
const InkContext = createContext<Ink>(settledInk);

function renderChildren(children: readonly DrawChild[]): ReactNode[] {
  return children.map((child) => (child.kind === "text" ? child.text : <DrawNode key={child.node} el={child} />));
}

/**
 * One drawing element. Memoized on the element object: the drawing tree
 * replaces only the elements an op touched, so everything else skips
 * rendering. Props come from the shared allowlist; nothing from the model
 * reaches the DOM as markup.
 */
const DrawNode = memo(function DrawNode({ el }: { el: DrawElement }) {
  const ink = useContext(InkContext);
  const props: Record<string, unknown> = { ...el.props, "data-node": el.node };
  if (el.entrance === "stroke") {
    props.className = "ink-stroke";
    props.ref = ink.stroke;
  } else if (el.entrance === "fade") {
    props.className = "ink-fade";
    props.ref = ink.fade;
  }
  return createElement(el.tag, props, ...renderChildren(el.children));
});

/**
 * A model's drawing, rendered from its ops as React elements. The root op
 * gives the viewBox, ink color, and font; everything else is its children.
 */
export function Drawing({ root, ink = settledInk, label }: { root: DrawElement | null; ink?: Ink; label: string }) {
  return (
    <InkContext.Provider value={ink}>
      <svg viewBox="0 0 400 400" {...(root?.props ?? {})} className="drawing absolute inset-0 size-full" role="img" aria-label={label}>
        {root && <g>{renderChildren(root.children)}</g>}
      </svg>
    </InkContext.Provider>
  );
}
