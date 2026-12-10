"use client";

import { Check, Pointer } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef } from "react";
import { ARENA_TIMINGS } from "@config/arena";
import { GlassPanel } from "@/components/ui/GlassPanel";
import { voteShare, votesLabel } from "@/lib/payoff";
import type { Side } from "@/shared/protocol";
import { useArena, useArenaClient } from "./arena-context";
import { SIDE_STYLE } from "./sides";
import { useVote } from "./vote-state";

const NO_VOTES = { a: 0, b: 0, voters: 0 };
const EASE = [0.2, 0.9, 0.1, 1] as const;

/**
 * During the vote, the whole paper is a button. The pill at the bottom
 * says so. A tap here never wakes the booth: in an attract match it is a
 * vote, not a request for the picker.
 */
export function VoteTarget({ side }: { side: Side }) {
  const s = SIDE_STYLE[side];
  const voting = useArena((snap) => snap.state.phase === "vote");
  const { mine, vote } = useVote();
  const chosen = mine === side;
  return (
    <AnimatePresence>
      {voting && (
        <motion.button
          key="vote"
          type="button"
          className="absolute inset-0 z-20 flex cursor-pointer items-end justify-center pb-[1.5rem] outline-none"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => vote(side)}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: { duration: 0.2 } }}
          aria-label={`Vote for drawing ${s.letter}`}
          aria-pressed={chosen}
          data-testid={`vote-${side}`}
        >
          <motion.span
            className={[
              "relative flex items-center gap-[0.75rem] rounded-full px-[1.75rem] py-[0.85rem] text-[2rem] font-bold leading-none text-bg",
              s.bg,
              chosen ? "shadow-[0_0_0_0.3rem_rgb(255_255_255/0.95),0_0_2.5rem_rgb(255_255_255/0.5)]" : "shadow-[0_0.75rem_2rem_-0.5rem_rgb(7_11_20/0.6)]",
            ].join(" ")}
            initial={{ y: "1.5rem", scale: 0.85 }}
            animate={{ y: "0rem", scale: chosen ? 1.08 : 1 }}
            transition={{ type: "spring", stiffness: 380, damping: 22 }}
          >
            {!chosen && <span className={`ripple absolute inset-0 rounded-full ${s.bg}`} aria-hidden />}
            {chosen ? (
              <Check className="relative size-[2rem]" strokeWidth={3.25} aria-hidden />
            ) : (
              <Pointer className="relative size-[2rem]" strokeWidth={2.5} aria-hidden />
            )}
            <span className="relative">{chosen ? "Your vote" : `Vote ${s.letter}`}</span>
          </motion.span>
        </motion.button>
      )}
    </AnimatePresence>
  );
}

/** Seconds left in the vote, from the server's deadline. Clamped to the vote length. */
function secondsLeft(endsAt: number | null, now: number): number {
  if (endsAt === null) return 0;
  return Math.min(ARENA_TIMINGS.voteMs, Math.max(0, endsAt - now)) / 1000;
}

const RING_RADIUS = 46;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

/**
 * The vote countdown around the seam's circle. A frame loop writes the
 * ring and the number into the DOM; React renders it once.
 */
export function VoteRing() {
  const client = useArenaClient();
  const ringRef = useRef<SVGCircleElement>(null);
  const numberRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let frame = 0;
    let text = "";
    const tick = () => {
      const snapshot = client.getSnapshot();
      // A tap can end the vote early. The ring keeps its last reading while it leaves, instead of dropping to 0.
      if (snapshot.state.phase !== "vote") {
        frame = requestAnimationFrame(tick);
        return;
      }
      const left = secondsLeft(snapshot.state.endsAt, client.serverNow());
      const ring = ringRef.current;
      if (ring) ring.style.strokeDashoffset = String(RING_LENGTH * (1 - left / (ARENA_TIMINGS.voteMs / 1000)));
      const next = String(Math.ceil(left));
      if (next !== text && numberRef.current) {
        numberRef.current.textContent = next;
        text = next;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [client]);

  return (
    <span className="relative grid size-full place-items-center" data-testid="vote-ring">
      <svg viewBox="0 0 100 100" className="absolute -inset-[0.85rem] size-[calc(100%+1.7rem)] -rotate-90" aria-hidden>
        <circle cx="50" cy="50" r={RING_RADIUS} className="fill-none stroke-line-strong" strokeWidth={5} />
        <circle
          ref={ringRef}
          cx="50"
          cy="50"
          r={RING_RADIUS}
          className="fill-none stroke-cyan drop-shadow-[0_0_0.35rem_rgb(0_209_255/0.9)]"
          strokeWidth={5}
          strokeLinecap="round"
          strokeDasharray={RING_LENGTH}
          strokeDashoffset={0}
        />
      </svg>
      <span ref={numberRef} className="tabular font-mono text-[2.5rem] font-bold leading-none text-text" />
    </span>
  );
}

function VoteCount({ side, count }: { side: Side; count: number }) {
  const s = SIDE_STYLE[side];
  return (
    <span className={`flex w-[8.5rem] shrink-0 items-center gap-[0.8rem] ${side === "b" ? "flex-row-reverse" : ""}`} data-testid={`votes-${side}`}>
      <span className={`grid size-[2.75rem] shrink-0 place-items-center rounded-[0.6rem] text-[1.5rem] font-bold text-bg ${s.bg}`}>{s.letter}</span>
      <motion.span
        key={count}
        initial={{ scale: 1.5, opacity: 0.4 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ type: "spring", stiffness: 500, damping: 20 }}
        className={`tabular font-mono text-[2.5rem] font-bold leading-none ${s.text}`}
      >
        {count}
      </motion.span>
    </span>
  );
}

/**
 * The crowd's vote as a tug of war: A's color pulls from the left, B's
 * from the right, and the knot sits where the votes split. It replaces the
 * two telemetry strips while the vote is open.
 */
export function VoteBar() {
  const voting = useArena((s) => s.state.phase === "vote");
  const votes = useArena((s) => s.state.match?.votes ?? NO_VOTES);
  const { mine } = useVote();
  const share = voteShare(votes);
  const total = votes.a + votes.b;
  const caption = mine ? `You voted ${SIDE_STYLE[mine].letter}. ${votesLabel(total)}` : total > 0 ? votesLabel(total) : "Tap the drawing you like best";
  return (
    <AnimatePresence>
      {voting && (
        <motion.div
          key="vote-bar"
          className="absolute inset-x-0 bottom-0 h-(--strip-height)"
          initial={{ opacity: 0, y: "1rem" }}
          animate={{ opacity: 1, y: "0rem", transition: { duration: 0.45, ease: EASE, delay: 0.22 } }}
          exit={{ opacity: 0, y: "0.5rem", transition: { duration: 0.2 } }}
          data-testid="vote-bar"
          data-a={votes.a}
          data-b={votes.b}
        >
          <GlassPanel className="flex h-full items-center gap-[1.25rem] overflow-hidden px-[0.9rem]">
            <VoteCount side="a" count={votes.a} />
            <div className="flex min-w-0 flex-1 flex-col gap-[0.55rem]">
              <span className="text-center font-mono text-[1.125rem] font-semibold uppercase leading-none tracking-[0.12em] text-muted" data-testid="vote-caption">
                {caption}
              </span>
              <div className="relative h-[1.1rem]">
                <div className="absolute inset-0 overflow-hidden rounded-full bg-side-b">
                  <motion.div
                    className="absolute inset-y-0 left-0 w-full origin-left bg-side-a"
                    initial={false}
                    animate={{ scaleX: share }}
                    transition={{ type: "spring", stiffness: 140, damping: 18 }}
                  />
                </div>
                <motion.span
                  className="absolute top-1/2 size-[2.1rem] -translate-x-1/2 -translate-y-1/2 rounded-full border-[0.3rem] border-bg bg-white shadow-[0_0_1.25rem_rgb(255_255_255/0.75)]"
                  initial={false}
                  animate={{ left: `${share * 100}%` }}
                  transition={{ type: "spring", stiffness: 140, damping: 18 }}
                  aria-hidden
                >
                  <span className="knot-wiggle absolute inset-0 rounded-full" />
                </motion.span>
              </div>
            </div>
            <VoteCount side="b" count={votes.b} />
          </GlassPanel>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
