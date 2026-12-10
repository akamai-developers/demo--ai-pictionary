"use client";

import { animate } from "motion/react";
import { useEffect, useRef } from "react";
import { useArena } from "./arena-context";
import { fitPrompt, PROMPT_LINE_CLASS, promptRem } from "./PromptHeadline";

/** Length of the flight from the tapped card to the headline. The headline's own entrance ends about now. */
export const PROMPT_FLIGHT_S = 0.62;
/** Marks the headline box while a flight runs; globals.css hides the headline's text until the copy lands on it. */
const FLYING_ATTR = "data-prompt-flight";

const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** A copy of the match headline, laid out exactly as the real one will be, in a box over the headline's box. */
function headlineCopy(prompt: string, box: DOMRect): { frame: HTMLDivElement; line: HTMLDivElement } {
  const frame = document.createElement("div");
  Object.assign(frame.style, {
    position: "fixed",
    left: `${box.left}px`,
    top: `${box.top}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  });
  const line = document.createElement("div");
  line.className = PROMPT_LINE_CLASS;
  line.textContent = prompt;
  frame.append(line);
  return { frame, line };
}

/**
 * When a match starts from a card tapped on this screen, the card's text
 * lifts off the card and grows into the headline, so the tap reads as the
 * cause of everything that follows. The copy is the headline itself, laid
 * out where the headline will be and started small over the card; the real
 * headline stays hidden under it until it lands, so the handoff is exact.
 * Matches started any other way (the operator, `watch:arena`), attract
 * matches, and pages loaded mid-match get no flight.
 */
export function PromptFlight() {
  const matchId = useArena((s) => s.state.match?.matchId ?? null);
  const prompt = useArena((s) => s.state.match?.prompt ?? null);
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !matchId || !prompt) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    // The picker is still on the page for its exit animation.
    const text = document.querySelector<HTMLElement>('[data-testid="prompt-card"][data-chosen="1"] [data-card-text]');
    const target = document.querySelector<HTMLElement>('[data-testid="prompt"]');
    if (!text || !target || normalize(text.textContent ?? "") !== normalize(prompt)) return;
    const from = text.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    if (from.width === 0 || box.width === 0) return;

    const { frame, line } = headlineCopy(prompt, box);
    host.append(frame);
    fitPrompt(line, frame, promptRem(prompt));
    const end = line.getBoundingClientRect();
    target.setAttribute(FLYING_ATTR, "");
    text.style.visibility = "hidden";

    // Start over the card's text, as wide as it at most, then grow into place.
    const cardSize = parseFloat(getComputedStyle(text).fontSize);
    const lineSize = parseFloat(getComputedStyle(line).fontSize);
    const startScale = Math.min(cardSize / lineSize, from.width / end.width);
    const dx = from.left + from.width / 2 - (end.left + end.width / 2);
    const dy = from.top + from.height / 2 - (end.top + end.height / 2);
    const path = { duration: PROMPT_FLIGHT_S, ease: [0.4, 0, 0.2, 1] as const };
    const flight = animate(
      line,
      { x: [dx, 0], y: [dy, 0], scale: [startScale, 1], opacity: [0, 1, 1] },
      { duration: PROMPT_FLIGHT_S, x: path, y: path, scale: path, opacity: { duration: PROMPT_FLIGHT_S, times: [0, 0.15, 1] } },
    );
    const land = () => {
      target.removeAttribute(FLYING_ATTR);
      frame.remove();
    };
    void flight.then(land);

    return () => {
      flight.stop();
      land();
      text.style.visibility = "";
    };
  }, [matchId, prompt]);

  return <div ref={hostRef} className="pointer-events-none fixed inset-0 z-50" aria-hidden data-testid="prompt-flight" />;
}
