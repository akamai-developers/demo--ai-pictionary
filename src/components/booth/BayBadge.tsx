"use client";

import { Check } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { TIER_LABELS } from "@config/models";
import { formatSeconds } from "@/lib/format";
import { readableOn, withAlpha } from "@/lib/payoff";
import type { RevealCard, Side } from "@/shared/protocol";
import { useArena } from "./arena-context";
import { SIDE_STYLE } from "./sides";

/** Half a turn each way: the front folds away, then the back unfolds. Each face turns on its own center. */
const HALF_TURN_S = 0.3;
/** Side B flips a beat after side A. */
const STAGGER_S = 0.14;

/** A side that finished while the other is still drawing shows its time. */
function FinishFlag({ side }: { side: Side }) {
  const phase = useArena((s) => s.state.phase);
  const doneMs = useArena((s) => (s.state.match?.sides[side].status === "done" ? s.state.match.sides[side].telemetry.elapsedMs : null));
  const show = doneMs !== null && (phase === "draw" || phase === "judge");
  return (
    <AnimatePresence>
      {show && (
        <motion.span
          key="done"
          initial={{ opacity: 0, x: "1.5rem" }}
          animate={{ opacity: 1, x: "0rem" }}
          exit={{ opacity: 0, transition: { duration: 0.2 } }}
          transition={{ type: "spring", stiffness: 380, damping: 26 }}
          className="ml-auto flex h-[2.25rem] items-center gap-[0.5rem] self-center rounded-full bg-live/15 px-[0.9rem] font-mono text-[1.25rem] font-bold uppercase tracking-[0.06em] text-live"
          data-testid={`done-${side}`}
        >
          <Check className="size-[1.25rem]" strokeWidth={3.25} aria-hidden />
          Done {formatSeconds(doneMs)}
        </motion.span>
      )}
    </AnimatePresence>
  );
}

/** "Google · 26B", or the tier when the name states no size. */
function modelMeta(card: RevealCard): string {
  return `${card.provider} · ${card.parameterSize ?? TIER_LABELS[card.tier]}`;
}

/** The real name, in the model's own color. Only rendered once the reveal has happened. */
function NameFace({ side, card, delay }: { side: Side; card: RevealCard; delay: number | null }) {
  const s = SIDE_STYLE[side];
  return (
    <motion.div
      className="flex min-w-0 items-stretch [grid-area:1/1] justify-self-start"
      style={{ transformPerspective: 700 }}
      initial={delay === null ? false : { rotateY: -90, opacity: 0 }}
      animate={{ rotateY: 0, opacity: 1 }}
      transition={{ rotateY: { duration: 0.42, ease: [0.2, 1.4, 0.4, 1], delay: delay ?? 0 }, opacity: { duration: 0.05, delay: delay ?? 0 } }}
      data-testid={`name-${side}`}
    >
      <span
        className="grid w-[2.75rem] shrink-0 place-items-center rounded-tl-[0.75rem] text-[1.5rem] font-bold"
        style={{ backgroundColor: card.accentColor, color: readableOn(card.accentColor) }}
      >
        {s.letter}
      </span>
      <span
        className="flex min-w-0 items-center gap-[0.85rem] rounded-tr-[0.75rem] px-[1rem]"
        style={{ backgroundColor: withAlpha(card.accentColor, 0.2), boxShadow: `inset 0 -0.2rem 0 ${card.accentColor}` }}
      >
        <span className="truncate text-[1.625rem] font-bold leading-none text-text">{card.name}</span>
        <span className="shrink-0 whitespace-nowrap font-mono text-[1.125rem] font-semibold uppercase leading-none tracking-[0.06em] text-muted">
          {modelMeta(card)}
        </span>
      </span>
    </motion.div>
  );
}

/**
 * The plate above a bay. "Mystery model" until the reveal, then it flips
 * to the model's real name, maker, and size in the model's own color. The
 * name is not in the page before the reveal: the back face is rendered
 * only once the reveal event has arrived.
 */
export function BayBadge({ side }: { side: Side }) {
  const s = SIDE_STYLE[side];
  const card = useArena((snap) => snap.state.match?.reveal?.[side] ?? null);
  const showing = useArena((snap) => snap.state.phase === "reveal" || snap.state.phase === "gallery");
  const settled = useArena((snap) => snap.settled.revealed && snap.settled.matchId === snap.state.match?.matchId);
  const flipped = card !== null && showing;
  const stagger = side === "b" ? STAGGER_S : 0;
  return (
    <div className="flex h-[2.75rem] items-stretch" data-testid={`badge-${side}`} data-flipped={flipped ? "1" : "0"}>
      <div className="grid min-w-0">
        <motion.div
          className="flex items-stretch [grid-area:1/1] justify-self-start"
          style={{ transformPerspective: 700 }}
          initial={false}
          animate={flipped ? { rotateY: 90, opacity: 0 } : { rotateY: 0, opacity: 1 }}
          transition={{
            rotateY: { duration: HALF_TURN_S, ease: "easeIn", delay: flipped ? stagger : 0 },
            opacity: { duration: 0.05, delay: flipped ? stagger + HALF_TURN_S - 0.05 : 0 },
          }}
          aria-hidden={flipped}
        >
          <span className={`grid w-[2.75rem] place-items-center rounded-tl-[0.75rem] ${s.bg} text-[1.5rem] font-bold text-bg`}>{s.letter}</span>
          <span
            className={`flex items-center gap-[0.6rem] rounded-tr-[0.75rem] ${s.bgSoft} px-[1rem] text-[1.375rem] font-bold uppercase tracking-[0.1em] ${s.text}`}
          >
            Mystery model
            <span className="font-mono text-[1.25rem] opacity-70">?</span>
          </span>
        </motion.div>
        {flipped && card && <NameFace side={side} card={card} delay={settled ? null : stagger + HALF_TURN_S} />}
      </div>
      <FinishFlag side={side} />
    </div>
  );
}
