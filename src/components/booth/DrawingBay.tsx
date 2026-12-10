"use client";

import { Flag } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { noWinner, withAlpha } from "@/lib/payoff";
import type { Side } from "@/shared/protocol";
import { useArena } from "./arena-context";
import { BayBadge } from "./BayBadge";
import { Drawing } from "./Drawing";
import { JudgeBubble } from "./JudgeBubble";
import { PenTip } from "./pen";
import { SIDE_STYLE } from "./sides";
import { ThinkingLayer } from "./ThinkingLayer";
import { LoserShade, WINNER_DELAY_S, WinnerPlate } from "./Verdict";
import { VoteTarget } from "./Vote";

/** A side with no drawing. A race result, not an error. */
function DnfCard({ side }: { side: Side }) {
  return (
    <motion.div
      className="dnf-stripes absolute inset-0 grid place-items-center"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.4 }}
      data-testid={`dnf-${side}`}
    >
      <motion.div
        initial={{ opacity: 0, scale: 1.2, rotate: -4 }}
        animate={{ opacity: 1, scale: 1, rotate: -4 }}
        transition={{ type: "spring", stiffness: 320, damping: 17, delay: 0.15 }}
        className="flex flex-col items-center gap-[0.75rem] rounded-[1rem] border-[0.3rem] border-ink bg-paper px-[2.5rem] py-[1.75rem] shadow-[0_1rem_2.5rem_-1rem_rgb(27_31_42/0.55)]"
      >
        <Flag className="size-[3rem] text-ink" strokeWidth={2.25} aria-hidden />
        <span className="text-[3rem] font-bold uppercase leading-none tracking-[0.02em] text-ink">Did not finish</span>
        <span className="text-[1.375rem] text-ink/65">No drawing came back.</span>
      </motion.div>
    </motion.div>
  );
}

/**
 * Behind the winning paper while the result is up: a glow in the winner's
 * own color that breathes slowly, so the screen keeps moving after the
 * confetti has fallen. It lands with the winner plate.
 */
function WinnerGlow({ side }: { side: Side }) {
  const accent = useArena((s) => {
    const reveal = s.state.match?.reveal;
    const showing = s.state.phase === "reveal" || s.state.phase === "gallery";
    return showing && reveal && reveal.winner === side && !noWinner(reveal) ? reveal[side].accentColor : null;
  });
  const settled = useArena((s) => s.settled.revealed && s.settled.matchId === s.state.match?.matchId);
  return (
    <AnimatePresence>
      {accent && (
        <motion.div
          key="glow"
          className="pointer-events-none absolute inset-0 rounded-[0.75rem]"
          initial={settled ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: { duration: 0.3 } }}
          transition={{ duration: 0.8, delay: settled ? 0 : WINNER_DELAY_S }}
          aria-hidden
          data-testid={`winner-glow-${side}`}
        >
          <div
            className="winner-glow absolute inset-0 rounded-[0.75rem]"
            style={{ boxShadow: `0 0 5rem 0.75rem ${withAlpha(accent, 0.5)}, 0 0 1.5rem 0.25rem ${withAlpha(accent, 0.55)}` }}
          />
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** A light band sweeping the drawing while the vision model looks at it. */
function JudgeScan() {
  return (
    <motion.div
      className="pointer-events-none absolute inset-0 overflow-hidden"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.4 } }}
      aria-hidden
    >
      <div className="judge-scan absolute inset-x-0 top-0 h-1/4" />
    </motion.div>
  );
}

/**
 * A square of light paper. Models draw for a light background, and the PNG
 * sent to the judge uses the same color. The drawing renders from ops as
 * React elements, each shape drawing itself on as it arrives, with a pen
 * tip on the newest stroke. Then, in layers over it: the judge's verdict,
 * the vote button, and the result.
 */
export function DrawingBay({ side }: { side: Side }) {
  const s = SIDE_STYLE[side];
  const matchId = useArena((snap) => snap.state.match?.matchId ?? null);
  const status = useArena((snap) => snap.state.match?.sides[side].status ?? null);
  const phase = useArena((snap) => snap.state.phase);
  const drawing = useArena((snap) => snap.drawings[side]);
  const judged = useArena((snap) => snap.state.match?.sides[side].judge != null);
  const paperRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [pen] = useState(() => new PenTip());
  const drawingNow = phase === "draw" && status === "drawing";

  useEffect(() => {
    pen.attach(paperRef.current, tipRef.current);
    return () => pen.detach();
  }, [pen]);

  useEffect(() => {
    pen.setActive(drawingNow);
  }, [pen, drawingNow]);

  return (
    <figure className="flex flex-col" data-testid={`bay-${side}`} data-status={status ?? "none"}>
      <BayBadge side={side} />
      <div className="relative">
        <WinnerGlow side={side} />
        <div
          ref={paperRef}
          className={`relative aspect-square w-full overflow-hidden rounded-b-[0.75rem] rounded-tr-[0.75rem] border-[0.25rem] ${s.border} bg-paper ${s.glow}`}
          data-testid={`paper-${side}`}
        >
          <AnimatePresence initial={false}>
            <motion.div
              key={matchId ?? "none"}
              className="absolute inset-0"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.35 }}
            >
              <Drawing root={drawing} ink={pen.ink} label={`Drawing ${s.letter}`} />
            </motion.div>
          </AnimatePresence>
          <ThinkingLayer side={side} />
          <div ref={tipRef} className={`pen-tip ${s.tipGlow}`} aria-hidden />
          <AnimatePresence>{status === "dnf" && <DnfCard key="dnf" side={side} />}</AnimatePresence>
          <AnimatePresence>{phase === "judge" && status === "done" && !judged && <JudgeScan key="scan" />}</AnimatePresence>
          <JudgeBubble side={side} />
          <LoserShade side={side} />
          <WinnerPlate side={side} />
          <VoteTarget side={side} />
        </div>
      </div>
    </figure>
  );
}
