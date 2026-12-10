"use client";

import { Check, ScanEye, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef } from "react";
import { guessText, isNoGuess, percent } from "@/lib/payoff";
import type { JudgeResult, Phase, Side } from "@/shared/protocol";
import { useArena } from "./arena-context";

/**
 * Once the vote opens, the bubble steps back toward the top corner so the
 * drawing shows. The guess stays above the 1.125rem floor: 2.125rem x 0.72.
 */
const COMPACT_SCALE = 0.72;
/** Typing speed of the guess. A five-word guess takes about a second. */
const CHARS_PER_SEC = 34;
/** The bubble pops in this long before the first letter. */
const POP_MS = 320;
/** Side B speaks a beat after side A. */
const STAGGER_MS = 260;
/** The stamp lands this long after the last letter. */
const STAMP_AFTER_MS = 200;

const SHOWN: ReadonlySet<Phase> = new Set<Phase>(["judge", "vote", "reveal", "gallery"]);

function typingMs(text: string): number {
  return Math.max(350, (text.length / CHARS_PER_SEC) * 1000);
}

/** MATCH or MISS with the similarity, stamped onto the bubble's outer corner. */
function Stamp({ side, judge, delayMs }: { side: Side; judge: JudgeResult; delayMs: number }) {
  const Icon = judge.match ? Check : X;
  return (
    <motion.div
      className={[
        "absolute top-full -mt-[1.1rem] flex items-center gap-[0.55rem] rounded-[0.6rem] px-[0.95rem] py-[0.5rem] text-bg",
        "shadow-[0_0.6rem_1.4rem_-0.4rem_rgb(7_11_20/0.7)] outline-[0.14rem] -outline-offset-[0.32rem] outline-bg/35",
        judge.match ? "bg-match" : "bg-miss",
        side === "a" ? "left-[1.25rem]" : "right-[1.25rem]",
      ].join(" ")}
      initial={delayMs === 0 ? false : { opacity: 0, scale: 2.4, rotate: -14 }}
      animate={{ opacity: 1, scale: 1, rotate: -6 }}
      transition={{ type: "spring", stiffness: 520, damping: 24, delay: delayMs / 1000 }}
      data-testid={`stamp-${side}`}
      data-match={judge.match ? "1" : "0"}
    >
      <Icon className="size-[1.75rem]" strokeWidth={3.5} aria-hidden />
      <span className="text-[1.75rem] font-bold uppercase leading-none tracking-[0.05em]">{judge.match ? "Match" : "Miss"}</span>
      <span className="font-mono text-[1.625rem] font-bold leading-none">{percent(judge.similarity)}</span>
    </motion.div>
  );
}

/**
 * The guess, typed out letter by letter. The untyped rest of the text is
 * there but transparent, so the lines break the same way from the first
 * letter to the last and the bubble never changes size.
 */
function TypedGuess({ text, delayMs, typed }: { text: string; delayMs: number; typed: boolean }) {
  const shownRef = useRef<HTMLSpanElement>(null);
  const restRef = useRef<HTMLSpanElement>(null);
  const caretRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!typed) return;
    let frame = 0;
    const start = performance.now() + delayMs;
    const total = typingMs(text);
    const step = (now: number) => {
      const shown = shownRef.current;
      const rest = restRef.current;
      if (!shown || !rest) return;
      const progress = Math.min(1, Math.max(0, (now - start) / total));
      const count = Math.round(progress * text.length);
      if (shown.textContent?.length !== count) {
        shown.textContent = text.slice(0, count);
        rest.textContent = text.slice(count);
      }
      if (progress < 1) frame = requestAnimationFrame(step);
      else if (caretRef.current) caretRef.current.style.opacity = "0";
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [text, delayMs, typed]);

  return (
    <p className="text-[2.125rem] font-bold leading-[1.12] tracking-[-0.005em] text-text" data-testid="guess-text">
      <span ref={shownRef}>{typed ? "" : text}</span>
      <span ref={caretRef} className="relative inline-block w-0 align-baseline" style={typed ? undefined : { opacity: 0 }} aria-hidden>
        <span className="guess-caret absolute bottom-[-0.12em] left-[0.04em] h-[1em] w-[0.09em] bg-cyan" />
      </span>
      <span ref={restRef} className="text-transparent">
        {typed ? text : ""}
      </span>
    </p>
  );
}

/** The speech tail on the seam side of the bubble, pointing down toward the judge's eye between the bays. */
function Tail({ side }: { side: Side }) {
  const toRight = side === "a";
  return (
    <svg
      viewBox="0 0 30 18"
      className={`absolute top-[calc(100%-0.2rem)] h-[1.5rem] w-[2.5rem] ${toRight ? "right-[2.25rem]" : "left-[2.25rem] -scale-x-100"}`}
      aria-hidden
    >
      <path d="M2 0 L18 0 L28 16 Z" className="fill-surface" />
      <path d="M2 0.5 L28 16 L18 0.5" className="fill-none stroke-cyan" strokeWidth={2.6} strokeLinejoin="round" />
    </svg>
  );
}

/**
 * The vision judge's verdict on one drawing: a speech bubble with its
 * guess, then a MATCH or MISS stamp with the similarity. The judge never
 * saw the prompt; the stamp says whether its guess named it. When the
 * judge could not answer, the bubble says "No guess" and nothing is stamped.
 */
export function JudgeBubble({ side }: { side: Side }) {
  const phase = useArena((s) => s.state.phase);
  const matchId = useArena((s) => s.state.match?.matchId ?? null);
  const judge = useArena((s) => s.state.match?.sides[side].judge ?? null);
  const settled = useArena((s) => s.settled.matchId !== null && s.settled.matchId === s.state.match?.matchId && s.settled.judged[side]);
  const show = judge !== null && SHOWN.has(phase);
  const compact = phase !== "judge";
  const text = judge ? guessText(judge.guess) : "";
  // A verdict that was already on screen when this page connected shows at once.
  const startMs = settled ? 0 : POP_MS + (side === "b" ? STAGGER_MS : 0);
  const stampMs = settled ? 0 : startMs + typingMs(text) + STAMP_AFTER_MS;

  return (
    <AnimatePresence>
      {show && judge && (
        <motion.div
          key={`${matchId}-${side}`}
          className={`pointer-events-none absolute top-[1rem] z-10 max-w-[calc(100%-2rem)] ${side === "a" ? "right-[1rem]" : "left-[1rem]"}`}
          // Grows from its top corner by the seam, and later shrinks back toward it. One origin for both, so a vote
          // that opens while the bubble is still popping (a slow live judge) never makes it jump.
          style={{ originX: side === "a" ? 0.92 : 0.08, originY: 0 }}
          initial={settled ? false : { opacity: 0, scale: 0.6, y: "-0.75rem" }}
          animate={{ opacity: 1, scale: compact ? COMPACT_SCALE : 1, y: "0rem" }}
          exit={{ opacity: 0, transition: { duration: 0.25 } }}
          transition={{
            type: "spring",
            stiffness: compact ? 260 : 420,
            damping: compact ? 30 : 24,
            delay: side === "b" && !settled && !compact ? STAGGER_MS / 1000 : 0,
          }}
          data-testid={`judge-${side}`}
        >
          <div className="relative min-w-[19rem] rounded-[1.1rem] border-[0.2rem] border-cyan bg-surface px-[1.35rem] pb-[1.5rem] pt-[0.85rem] shadow-[0_1rem_2.5rem_-0.75rem_rgb(7_11_20/0.75),0_0_2rem_-0.5rem_rgb(0_209_255/0.45)]">
            {/* The label folds away when the bubble steps back: scaled down, it would be too small to read. */}
            <div className={`grid transition-[grid-template-rows,opacity] duration-300 ${compact ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]"}`}>
              <span className="flex min-h-0 items-center gap-[0.5rem] overflow-hidden pb-[0.45rem] font-mono text-[1.125rem] font-semibold uppercase leading-none tracking-[0.14em] text-cyan">
                <ScanEye className="size-[1.35rem] shrink-0" strokeWidth={2.25} aria-hidden />
                Judge&rsquo;s guess
              </span>
            </div>
            <TypedGuess text={text} delayMs={startMs} typed={!settled} />
            <Tail side={side} />
            {!isNoGuess(judge) && <Stamp side={side} judge={judge} delayMs={stampMs} />}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
