"use client";

import { animate, type Easing } from "motion/react";
import { useEffect, useRef } from "react";
import { useArena, useArenaClient } from "./arena-context";

/** Length of the flight from the bay to the film strip. The strip shows the new frame as it lands. */
export const FLIGHT_S = 0.95;
/** Give up on the flight if the drawing's PNG takes longer than this to load. The strip still gets it. */
const LOAD_TIMEOUT_MS = 1_200;

function timeout(ms: number): Promise<never> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms));
}

/**
 * When a drawing joins the gallery, a copy of it lifts off the winning bay
 * and flies into the first frame of the film strip. The copy is the
 * drawing's PNG, the same image the strip shows, so the handoff at the end
 * is invisible. Only for drawings that join while this page watches.
 */
export function GalleryFlight() {
  const client = useArenaClient();
  const landingKey = useArena((s) => s.landing?.key ?? null);
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    const img = imgRef.current;
    const snapshot = client.getSnapshot();
    const landing = snapshot.landing;
    if (!img || !landingKey || !landing || landing.key !== landingKey) return;
    if (snapshot.state.phase !== "gallery" || landing.matchId !== snapshot.state.match?.matchId) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const from = document.querySelector(`[data-testid="paper-${landing.item.winner}"] svg.drawing`);
    const to = document.querySelector("[data-gallery-anchor]");
    if (!from || !to) return;

    let cancelled = false;
    let flight: { stop: () => void } | null = null;
    void (async () => {
      img.src = landing.item.imageUrl;
      try {
        await Promise.race([img.decode(), timeout(LOAD_TIMEOUT_MS)]);
      } catch {
        return;
      }
      if (cancelled) return;
      const a = from.getBoundingClientRect();
      const b = to.getBoundingClientRect();
      if (a.width === 0 || b.width === 0) return;
      Object.assign(img.style, { left: `${a.left}px`, top: `${a.top}px`, width: `${a.width}px`, height: `${a.height}px` });
      img.dataset.flying = "1";
      const dx = b.left - a.left;
      const dy = b.top - a.top;
      const scale = b.width / a.width;
      // A short lift, then a swoop into the frame. Each value names its own duration: a per-value transition does not inherit one.
      const swoop: Easing[] = ["easeOut", [0.55, 0, 0.2, 1]];
      const path = { duration: FLIGHT_S, times: [0, 0.22, 1], ease: swoop };
      flight = animate(
        img,
        {
          x: [0, dx * 0.08, dx],
          y: [0, -a.height * 0.06, dy],
          scale: [1, 1.04, scale],
          rotate: [0, -3, 0],
          opacity: [1, 1, 1, 0],
        },
        {
          duration: FLIGHT_S,
          x: path,
          y: path,
          scale: path,
          rotate: { duration: FLIGHT_S, times: [0, 0.4, 1], ease: "easeInOut" },
          opacity: { duration: FLIGHT_S, times: [0, 0.05, 0.9, 1] },
        },
      );
      await flight;
      if (!cancelled) delete img.dataset.flying;
    })();

    return () => {
      cancelled = true;
      flight?.stop();
      img.style.opacity = "0";
      delete img.dataset.flying;
    };
  }, [client, landingKey]);

  return (
    // eslint-disable-next-line @next/next/no-img-element -- a drawing PNG from our own API, moved by hand
    <img
      ref={imgRef}
      alt=""
      aria-hidden
      className="pointer-events-none fixed left-0 top-0 z-50 size-0 origin-top-left rounded-[0.5rem] bg-paper opacity-0 shadow-[0_2rem_4rem_-1rem_rgb(0_0_0/0.8)]"
      data-testid="gallery-flight"
    />
  );
}
