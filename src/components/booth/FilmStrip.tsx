"use client";

import { AnimatePresence, motion } from "motion/react";
import { galleryKey } from "@/client/arena-client";
import type { GalleryItem } from "@/shared/protocol";
import { GlassPanel } from "@/components/ui/GlassPanel";

const FRAMES = 12;
/** The new frame shows as the drawing flying in from its bay lands (GalleryFlight's FLIGHT_S, a little less). */
const LAND_S = 0.8;
const SLIDE = { type: "spring", stiffness: 210, damping: 28 } as const;

/** Sprocket holes along one edge of the strip. */
function Sprockets({ edge }: { edge: "top" | "bottom" }) {
  return (
    <div
      aria-hidden
      className={`absolute inset-x-[1rem] h-[0.5rem] ${edge === "top" ? "top-[0.4rem]" : "bottom-[0.4rem]"}`}
      style={{
        backgroundImage: "linear-gradient(to right, rgb(255 255 255 / 0.12) 0 0.9rem, transparent 0.9rem 1.6rem)",
        backgroundSize: "1.6rem 100%",
        borderRadius: "0.15rem",
      }}
    />
  );
}

/**
 * Finished drawings, newest first. Drawings here are PNG images, never
 * inline SVG, so ids cannot collide and the DOM stays small. When a
 * drawing joins, the others slide over one frame and the new one appears
 * in the first frame as the copy flying in from its bay lands there.
 * `landingKey` is that drawing's key (src/client/arena-client.ts).
 */
export function FilmStrip({ items, landingKey = null, compact = false }: { items: readonly GalleryItem[]; landingKey?: string | null; compact?: boolean }) {
  const shown = items.slice(0, FRAMES);
  const empty = Math.max(0, FRAMES - shown.length);
  return (
    <GlassPanel className={`relative h-full overflow-hidden ${compact ? "[--frame-size:2.25rem]" : "[--frame-size:6.25rem]"}`} data-testid="gallery">
      {!compact && <><Sprockets edge="top" /><Sprockets edge="bottom" /></>}
      <div className="flex h-full items-center gap-[0.75rem] px-[1rem]">
        <span className={`shrink-0 font-mono text-[1.125rem] font-semibold uppercase tracking-[0.15em] text-muted ${compact ? "" : "w-[1.5rem] [writing-mode:vertical-rl] rotate-180"}`}>
          Gallery
        </span>
        <div className="relative flex h-full min-w-0 flex-1 items-center gap-[0.75rem]">
          {/* Where the first frame sits: the drawing flying in from a bay aims here. */}
          <span data-gallery-anchor aria-hidden className="pointer-events-none absolute left-0 top-1/2 size-(--frame-size) -translate-y-1/2" />
          <AnimatePresence initial={false} mode="popLayout">
            {shown.map((item) => {
              const key = galleryKey(item);
              const landing = key === landingKey;
              return (
                <motion.img
                  key={key}
                  layout="position"
                  src={item.imageUrl}
                  alt={item.prompt}
                  className="size-(--frame-size) shrink-0 rounded-[0.4rem] bg-paper object-cover"
                  initial={{ opacity: 0, scale: landing ? 1 : 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.6, transition: { duration: 0.3 } }}
                  transition={{
                    layout: SLIDE,
                    opacity: { duration: landing ? 0.2 : 0.35, delay: landing ? LAND_S : 0 },
                    scale: { type: "spring", stiffness: 300, damping: 22 },
                  }}
                  data-testid="gallery-item"
                  data-match={item.matchId}
                />
              );
            })}
            {Array.from({ length: empty }, (_, i) => (
              <motion.span
                key={`empty-${shown.length + i}`}
                layout="position"
                transition={{ layout: SLIDE }}
                exit={{ opacity: 0, transition: { duration: 0.2 } }}
                className="size-(--frame-size) shrink-0 rounded-[0.4rem] border border-dashed border-line-strong bg-paper/[0.04]"
              />
            ))}
          </AnimatePresence>
        </div>
      </div>
    </GlassPanel>
  );
}
