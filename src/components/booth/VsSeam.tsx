"use client";

import { Flag, Pointer, ScanEye, Trophy } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { noWinner } from "@/lib/payoff";
import type { Phase } from "@/shared/protocol";
import { useArena } from "./arena-context";
import { DrawingClock } from "./MatchCountdown";
import { SIDE_STYLE } from "./sides";
import { WINNER_DELAY_S } from "./Verdict";
import { VoteRing } from "./Vote";

type SeamMode = "vs" | "eye" | "ring" | "result";

function seamMode(phase: Phase, revealed: boolean): SeamMode {
  if (phase === "judge") return "eye";
  if (phase === "vote") return "ring";
  if (revealed && (phase === "reveal" || phase === "gallery")) return "result";
  return "vs";
}

/**
 * During an attract match: the whole screen is a button. A bobbing finger
 * between the drawings, where a passerby looks; the words are in the
 * header ("Tap anywhere to play"), so they are not repeated here.
 */
function TapToPlay() {
  return (
    <motion.div
      initial={{ opacity: 0, y: "1rem" }}
      animate={{ opacity: 1, y: "0rem" }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.4, delay: 0.3 }}
      className="absolute bottom-[3rem] left-1/2 grid size-[5.5rem] -translate-x-1/2 place-items-center"
      role="img"
      aria-label="Tap to play"
      data-testid="tap-to-play"
    >
      <span className="ripple absolute inset-0 rounded-full bg-cyan" />
      <span className="ripple absolute inset-0 rounded-full bg-cyan" style={{ animationDelay: "1.2s" }} />
      <span className="tap-bob relative grid size-full place-items-center rounded-full bg-cyan text-bg shadow-[0_0_2.5rem_rgb(0_209_255/0.7)]">
        <Pointer className="size-[2.75rem]" strokeWidth={2.25} aria-hidden />
      </span>
    </motion.div>
  );
}

/**
 * The circle's content swaps in place: the old icon shrinks away while the
 * new one grows in a beat later, so the circle is never empty.
 */
const swap = {
  initial: { scale: 0.5, opacity: 0 },
  animate: { scale: 1, opacity: 1, transition: { type: "spring", stiffness: 380, damping: 22, delay: 0.08 } },
  exit: { scale: 0.5, opacity: 0, transition: { duration: 0.16, ease: "easeIn" } },
} as const;
const SLOT = "absolute inset-0 grid place-items-center";

/** The circle's label, under it. */
function SeamLabel({
  children,
  className = "text-cyan",
  testId,
  delay = 0,
}: {
  children: React.ReactNode;
  className?: string;
  testId?: string;
  delay?: number;
}) {
  return (
    <motion.span
      initial={{ opacity: 0, y: "-0.5rem" }}
      animate={{ opacity: 1, y: "0rem", transition: { delay } }}
      exit={{ opacity: 0, transition: { duration: 0.15 } }}
      className={`absolute left-1/2 top-[calc(50%+1.5rem)] -translate-x-1/2 whitespace-nowrap text-center font-mono text-[1.25rem] font-bold uppercase tracking-[0.12em] ${className}`}
      data-testid={testId}
    >
      {children}
    </motion.span>
  );
}

/**
 * The seam between the bays. VS while they draw, the judge's eye while the
 * vision model looks, the vote countdown, then the winner's side.
 */
export function VsSeam() {
  const phase = useArena((s) => s.state.phase);
  const attract = useArena((s) => s.state.match?.attract ?? false);
  const reveal = useArena((s) => s.state.match?.reveal ?? null);
  const mode = seamMode(phase, reveal !== null);
  const winner = reveal && !noWinner(reveal) ? reveal.winner : null;
  return (
    <div className="relative flex w-[8rem] shrink-0 items-center justify-center self-stretch" data-testid="vs" data-mode={mode}>
      <div className="absolute inset-y-[4rem] left-1/2 w-[0.125rem] -translate-x-1/2 bg-linear-to-b from-side-a/0 via-line-strong to-side-b/0" />
      <motion.div
        initial={{ scale: 0.4, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ type: "spring", stiffness: 260, damping: 15, delay: 0.2 }}
        className={[
          "relative grid size-[5.5rem] -translate-y-[2.5rem] place-items-center rounded-full border bg-surface-2 transition-[border-color,box-shadow] duration-300",
          mode === "eye" || mode === "ring"
            ? "border-cyan shadow-[0_0_3rem_-0.25rem_rgb(0_209_255/0.8)]"
            : mode === "result" && winner
              ? "border-gold shadow-[0_0_3rem_-0.25rem_rgb(255_200_61/0.75)]"
              : "border-line-strong shadow-[0_0_2.5rem_-0.5rem_rgb(0_209_255/0.45)]",
        ].join(" ")}
      >
        <AnimatePresence initial={false}>
          {mode === "eye" && (
            <motion.span key="eye" {...swap} className={`${SLOT} text-cyan`}>
              <ScanEye className="size-[2.75rem]" strokeWidth={2} aria-hidden />
            </motion.span>
          )}
          {mode === "ring" && (
            <motion.span key="ring" {...swap} className={SLOT}>
              <VoteRing />
            </motion.span>
          )}
          {mode === "result" && (
            // No trophy when nobody won: the flag of the two did-not-finish cards.
            <motion.span
              key="result"
              {...swap}
              animate={{ scale: 1, opacity: 1, transition: { type: "spring", stiffness: 360, damping: 16, delay: 0.08 } }}
              className={`${SLOT} ${winner ? "text-gold" : "text-muted"}`}
            >
              {winner ? <Trophy className="size-[2.6rem]" strokeWidth={2} aria-hidden /> : <Flag className="size-[2.4rem]" strokeWidth={2} aria-hidden />}
            </motion.span>
          )}
          {mode === "vs" && (
            <motion.span key="vs" {...swap} className={SLOT}>
              <span className="-skew-x-[10deg] bg-linear-to-br from-side-a to-side-b bg-clip-text text-[2.5rem] font-bold leading-none tracking-[-0.04em] text-transparent">
                VS
              </span>
            </motion.span>
          )}
        </AnimatePresence>
      </motion.div>
      {/* One label at a time: two crossfading in the same spot read as one jumbled word. */}
      <AnimatePresence mode="wait">
        {phase === "draw" && <SeamLabel key="time"><DrawingClock /></SeamLabel>}
        {mode === "eye" && <SeamLabel key="judging">Judging</SeamLabel>}
        {mode === "ring" && <SeamLabel key="vote">Vote</SeamLabel>}
        {mode === "result" && (
          // Says who won as the winner plate lands, after the names have flipped.
          <SeamLabel
            key="result"
            // "No winner" is nine letters: tighter tracking keeps it inside the 8rem seam.
            className={winner ? "text-gold" : "tracking-[0.03em]! text-muted"}
            testId="seam-result"
            delay={WINNER_DELAY_S}
          >
            {winner ? `${SIDE_STYLE[winner].letter} wins` : "No winner"}
          </SeamLabel>
        )}
      </AnimatePresence>
      <AnimatePresence>{attract && mode !== "ring" && <TapToPlay key="tap" />}</AnimatePresence>
    </div>
  );
}
