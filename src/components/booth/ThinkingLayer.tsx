"use client";

import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef } from "react";
import type { Side } from "@/shared/protocol";
import { useArena } from "./arena-context";
import { SIDE_STYLE } from "./sides";

/** Typing speed of the reasoning ticker. Reasoning arrives in batches; this spreads it out. */
const CHARS_PER_SEC = 110;
/** Never fall further behind the model than this. */
const MAX_BACKLOG = 240;
/** Characters kept in the ticker. The box shows the last few lines; the top fades out. */
const VISIBLE_CHARS = 360;

/** A pen tip held over the paper, pulsing: the model has not put anything down yet. */
function PenDot({ side }: { side: Side }) {
  const s = SIDE_STYLE[side];
  return (
    <span className="relative grid size-[5rem] place-items-center" aria-hidden>
      <span className={`ripple absolute inset-0 rounded-full ${s.bg}`} />
      <span className={`ripple absolute inset-0 rounded-full ${s.bg}`} style={{ animationDelay: "1.2s" }} />
      <span className={`relative size-[1.3rem] rounded-full bg-white ${s.tipGlow}`} />
    </span>
  );
}

function Poised({ side, label }: { side: Side; label: string }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-[2.25rem]">
      <PenDot side={side} />
      <span className="font-mono text-[1.5rem] font-semibold uppercase tracking-[0.22em] text-ink/55">{label}</span>
    </div>
  );
}

/**
 * The model's reasoning as a dim ticker. Text is typed out on a frame loop
 * that writes to the DOM directly, so it never re-renders React.
 */
function Ticker({ side, text }: { side: Side; text: string }) {
  const s = SIDE_STYLE[side];
  const textRef = useRef<HTMLSpanElement>(null);
  const shownRef = useRef(0);

  useEffect(() => {
    let frame = 0;
    let last = performance.now();
    const step = (now: number) => {
      const el = textRef.current;
      if (!el) return;
      const dt = Math.min(100, now - last);
      last = now;
      let shown = Math.min(text.length, shownRef.current + (dt / 1000) * CHARS_PER_SEC);
      if (text.length - shown > MAX_BACKLOG) shown = text.length - MAX_BACKLOG;
      shownRef.current = shown;
      const end = Math.floor(shown);
      el.textContent = text.slice(Math.max(0, end - VISIBLE_CHARS), end);
      if (end < text.length) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [text]);

  return (
    <div className="absolute inset-0 flex flex-col p-[1.75rem]" data-testid={`reasoning-${side}`}>
      <span className="flex items-center gap-[0.7rem] font-mono text-[1.25rem] font-semibold uppercase tracking-[0.2em] text-ink/60">
        <span className={`size-[0.7rem] rounded-full ${s.bg} pulse-soft`} aria-hidden />
        Thinking
      </span>
      <div className="grid flex-1 place-items-center">
        <PenDot side={side} />
      </div>
      {/* Bottom-anchored: the newest line sits at the bottom, older lines leave at the top. */}
      <div className="ticker-mask flex h-[11rem] shrink-0 flex-col justify-end overflow-hidden">
        <p className="whitespace-pre-wrap break-words font-mono text-[1.25rem] leading-[1.55] text-ink/55">
          <span ref={textRef} />
          <span className="caret" aria-hidden />
        </p>
      </div>
    </div>
  );
}

/**
 * What a bay shows before the first shape: a pen poised over the paper,
 * or the model's reasoning streaming as a ticker. Fades out when the
 * drawing starts.
 */
export function ThinkingLayer({ side }: { side: Side }) {
  const phase = useArena((s) => s.state.phase);
  const matchId = useArena((s) => s.state.match?.matchId ?? null);
  const status = useArena((s) => s.state.match?.sides[side].status ?? null);
  const reasoning = useArena((s) => s.state.match?.sides[side].reasoning ?? "");
  const waiting = phase === "draw" && (status === "connecting" || status === "thinking");
  return (
    <AnimatePresence>
      {waiting && (
        <motion.div
          key="waiting"
          className="pointer-events-none absolute inset-0"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: { duration: 0.35 } }}
          transition={{ duration: 0.3 }}
        >
          {reasoning ? (
            // Keyed by match: a new match types its reasoning from the start.
            <Ticker key={matchId} side={side} text={reasoning} />
          ) : (
            <Poised side={side} label={status === "thinking" ? "Thinking" : "Starting"} />
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
