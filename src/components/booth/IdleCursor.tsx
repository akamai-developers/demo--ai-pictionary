"use client";

import { useEffect } from "react";

/** How long the mouse pointer stays on screen after it last moved. */
export const CURSOR_IDLE_MS = 3000;

/**
 * Hides the mouse pointer on the booth screen once the mouse has been still
 * for a few seconds. From the aisle, a pointer parked over a drawing looks
 * like a glitch, and Chrome's kiosk mode keeps it on screen. Moving the mouse
 * brings it back. Touches never show it. The CSS rule is in globals.css.
 */
export function IdleCursor() {
  useEffect(() => {
    const root = document.documentElement;
    const hide = () => root.setAttribute("data-cursor", "hidden");
    let timer = setTimeout(hide, CURSOR_IDLE_MS);
    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      root.removeAttribute("data-cursor");
      clearTimeout(timer);
      timer = setTimeout(hide, CURSOR_IDLE_MS);
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", onMove);
      root.removeAttribute("data-cursor");
    };
  }, []);
  return null;
}
