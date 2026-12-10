"use client";

import { Trophy } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { decidedByLine, noWinner, withAlpha } from "@/lib/payoff";
import type { Side } from "@/shared/protocol";
import { useArena } from "./arena-context";

const NO_VOTES = { a: 0, b: 0, voters: 0 };

/** The winner plate lands after both badges have flipped. */
export const WINNER_DELAY_S = 0.75;

function useOutcome(side: Side): { show: boolean; won: boolean; settled: boolean } {
  const reveal = useArena((s) => s.state.match?.reveal ?? null);
  const showing = useArena((s) => s.state.phase === "reveal" || s.state.phase === "gallery");
  const settled = useArena((s) => s.settled.revealed && s.settled.matchId === s.state.match?.matchId);
  const show = reveal !== null && showing && !noWinner(reveal);
  return { show, won: show && reveal?.winner === side, settled };
}

/**
 * On the winning drawing: a plate with the trophy, the winning model's
 * name (the payoff, so it is the largest text on the plate), and what
 * decided it, the crowd or the judge. In the winner's own color.
 */
export function WinnerPlate({ side }: { side: Side }) {
  const { won, settled } = useOutcome(side);
  const reveal = useArena((s) => s.state.match?.reveal ?? null);
  const votes = useArena((s) => s.state.match?.votes ?? NO_VOTES);
  const accent = reveal ? reveal[side].accentColor : "#FFC83D";
  return (
    <AnimatePresence>
      {won && reveal && (
        <motion.div
          key="winner"
          // Above the confetti canvas (z-30 in Stage), so the falling pieces never cover the winner's name.
          className="pointer-events-none absolute inset-x-[1rem] bottom-[1.5rem] z-40 flex justify-center"
          initial={settled ? false : { opacity: 0, y: "2.5rem", scale: 0.8 }}
          animate={{ opacity: 1, y: "0rem", scale: 1 }}
          exit={{ opacity: 0, transition: { duration: 0.25 } }}
          transition={{ type: "spring", stiffness: 300, damping: 18, delay: settled ? 0 : WINNER_DELAY_S }}
          data-testid={`winner-${side}`}
          data-decided={reveal.decidedBy}
        >
          <div
            className="relative flex min-w-0 max-w-full items-center gap-[1.1rem] overflow-hidden rounded-[1.1rem] border-[0.22rem] bg-surface py-[0.95rem] pl-[1.4rem] pr-[1.75rem]"
            style={{ borderColor: accent, boxShadow: `0 1rem 2.5rem -0.75rem rgb(7 11 20 / 0.8), 0 0 3rem -0.25rem ${withAlpha(accent, 0.6)}` }}
          >
            <span aria-hidden className="plate-sheen" />
            <Trophy className="size-[3.25rem] shrink-0 text-gold drop-shadow-[0_0_0.75rem_rgb(255_200_61/0.6)]" strokeWidth={2} aria-hidden />
            <span className="flex min-w-0 flex-col gap-[0.5rem]">
              <span className="flex items-baseline gap-[0.75rem] whitespace-nowrap leading-none">
                <span className="text-[1.5rem] font-bold uppercase tracking-[0.12em] text-gold">Winner</span>
                <span className="text-[1.375rem] font-medium text-muted" data-testid={`decided-${side}`}>
                  {decidedByLine(reveal, votes)}
                </span>
              </span>
              <span className="display-condensed truncate text-[2.75rem] font-bold leading-[1.02] tracking-[-0.01em] text-text" data-testid={`winner-name-${side}`}>
                {reveal[side].name}
              </span>
            </span>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** The losing drawing dims a little once the winner is known. */
export function LoserShade({ side }: { side: Side }) {
  const { show, won, settled } = useOutcome(side);
  return (
    <AnimatePresence>
      {show && !won && (
        <motion.div
          key="shade"
          className="pointer-events-none absolute inset-0 z-10 bg-bg/40"
          initial={settled ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.6, delay: settled ? 0 : WINNER_DELAY_S }}
          data-testid={`loser-${side}`}
        />
      )}
    </AnimatePresence>
  );
}
