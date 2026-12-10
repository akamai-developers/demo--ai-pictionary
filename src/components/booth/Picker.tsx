"use client";

import { ArrowLeft, Check, Landmark, Play, Shuffle, SlidersHorizontal, type LucideIcon } from "lucide-react";
import { AnimatePresence, motion, useAnimate, type Variants } from "motion/react";
import { useEffect } from "react";
import { SUBJECTS, TWISTS, type PromptCard } from "@config/prompts";
import { usePicker } from "./picker-state";
import { cardIcon, subjectIcon, twistIcon } from "./prompt-icons";

const EASE = [0.2, 0.9, 0.1, 1] as const;

const grid: Variants = {
  hidden: {},
  shown: { transition: { staggerChildren: 0.05, delayChildren: 0.08 } },
  gone: { transition: { staggerChildren: 0.025 } },
};

const item: Variants = {
  hidden: { opacity: 0, y: "1.5rem", scale: 0.96 },
  shown: { opacity: 1, y: "0rem", scale: 1, transition: { duration: 0.45, ease: EASE } },
  gone: { opacity: 0, y: "-0.75rem", scale: 0.97, transition: { duration: 0.2, ease: "easeIn" } },
};

function CardButton({
  card,
  icon: Icon,
  chosen,
  disabled,
  onPick,
}: {
  card: PromptCard;
  icon: LucideIcon;
  chosen: boolean;
  disabled: boolean;
  onPick: () => void;
}) {
  return (
    <motion.li variants={item} className="min-h-0">
      <motion.button
        type="button"
        onClick={onPick}
        disabled={disabled && !chosen}
        whileTap={{ scale: 0.97 }}
        animate={chosen ? { scale: 1.03 } : { scale: 1 }}
        transition={{ type: "spring", stiffness: 420, damping: 28 }}
        data-testid="prompt-card"
        data-card={card.id}
        data-chosen={chosen ? "1" : "0"}
        aria-pressed={chosen}
        className={[
          "relative flex size-full flex-col justify-between overflow-hidden rounded-[1.25rem] border p-[1.5rem] text-left",
          "bg-[linear-gradient(160deg,rgb(18_28_49/0.95),rgb(12_19_34/0.9))] shadow-[inset_0_1px_0_rgb(255_255_255/0.07),0_1.5rem_3rem_-1.5rem_rgb(0_0_0/0.9)]",
          "transition-[border-color,box-shadow] duration-200",
          chosen
            ? "border-cyan shadow-[0_0_0_0.2rem_rgb(0_209_255/0.35),0_0_3rem_rgb(0_209_255/0.35)]"
            : "border-line-strong active:border-cyan",
          disabled && !chosen ? "opacity-60" : "",
        ].join(" ")}
      >
        {/* The card's icon again, large and faint, in the space above the text. */}
        <Icon
          className="pointer-events-none absolute -right-[1.5rem] -top-[1.75rem] size-[13rem] rotate-[-12deg] text-cyan/[0.07]"
          strokeWidth={1.5}
          aria-hidden
        />
        <span className="relative flex items-center gap-[0.8rem] text-[1.125rem] font-semibold text-cyan">
          <span className="grid size-[4rem] place-items-center rounded-[0.9rem] bg-cyan/12">
            <Icon className="size-[2.25rem]" strokeWidth={2} aria-hidden />
          </span>
          {card.study?.subject}
        </span>
        {chosen && <Check className="absolute right-[1.3rem] top-[1.3rem] size-[2.5rem] text-cyan" aria-hidden />}
        <span className="relative text-[2.75rem] font-bold leading-[1.06] tracking-[-0.01em] text-balance text-text" data-card-text>
          {card.text}
        </span>
      </motion.button>
    </motion.li>
  );
}

function CardGrid() {
  const picker = usePicker();
  const dealKey = picker.cards.map((card) => card.id).join("|");
  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.ol
        key={dealKey}
        variants={grid}
        initial="hidden"
        animate="shown"
        exit="gone"
        className={`grid min-h-0 flex-1 gap-[1.5rem] ${picker.cards.length <= 2 ? "grid-cols-2 content-center auto-rows-[24rem]" : "grid-cols-3 grid-rows-2"}`}
        data-testid="prompt-cards"
      >
        {picker.cards.map((card) => (
          <CardButton
            key={card.id}
            card={card}
            icon={cardIcon(card.id)}
            chosen={picker.chosen === card.id}
            disabled={picker.sending}
            onPick={() => picker.pickCard(card)}
          />
        ))}
      </motion.ol>
    </AnimatePresence>
  );
}

function Chip({ icon: Icon, label, selected, onPick, testId }: { icon: LucideIcon; label: string; selected: boolean; onPick: () => void; testId: string }) {
  return (
    <motion.li variants={item} className="min-h-0">
      <motion.button
        type="button"
        onClick={onPick}
        whileTap={{ scale: 0.96 }}
        data-testid={testId}
        aria-pressed={selected}
        className={[
          "flex size-full items-center gap-[1rem] rounded-[1rem] border px-[1.25rem] text-left transition-colors duration-150",
          selected
            ? "border-cyan bg-cyan text-bg shadow-[0_0_2.5rem_rgb(0_209_255/0.45)]"
            : "border-line-strong bg-surface-2/90 text-text active:border-cyan",
        ].join(" ")}
      >
        <Icon className={`size-[2rem] shrink-0 ${selected ? "text-bg" : "text-cyan"}`} strokeWidth={2} aria-hidden />
        <span className="text-[1.75rem] font-semibold leading-tight">{label}</span>
      </motion.button>
    </motion.li>
  );
}

function ChipGroup({ step, title, children }: { step: number; title: string; children: React.ReactNode }) {
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-[0.75rem]">
      <h2 className="flex items-center gap-[0.75rem] font-mono text-[1.25rem] font-semibold uppercase tracking-[0.14em] text-muted">
        <span className="grid size-[2rem] place-items-center rounded-full bg-cyan/15 text-cyan">{step}</span>
        {title}
      </h2>
      <motion.ol variants={grid} className="grid min-h-0 flex-1 grid-cols-4 grid-rows-2 gap-[1rem]">
        {children}
      </motion.ol>
    </section>
  );
}

function RemixBuilder() {
  const picker = usePicker();
  return (
    <motion.div
      key="remix"
      variants={grid}
      initial="hidden"
      animate="shown"
      exit="gone"
      className="flex min-h-0 flex-1 flex-col gap-[1.5rem]"
      data-testid="remix-builder"
    >
      <ChipGroup step={1} title="Pick a subject">
        {SUBJECTS.map((subject) => (
          <Chip
            key={subject.id}
            icon={subjectIcon(subject.id)}
            label={subject.label}
            selected={picker.subject === subject.id}
            onPick={() => picker.pickSubject(subject.id)}
            testId={`subject-${subject.id}`}
          />
        ))}
      </ChipGroup>
      <ChipGroup step={2} title="Pick a twist">
        {TWISTS.map((twist) => (
          <Chip
            key={twist.id}
            icon={twistIcon(twist.id)}
            label={twist.label}
            selected={picker.twist === twist.id}
            onPick={() => picker.pickTwist(twist.id)}
            testId={`twist-${twist.id}`}
          />
        ))}
      </ChipGroup>
    </motion.div>
  );
}

function ControlButton({ icon: Icon, label, onClick, testId }: { icon: LucideIcon; label: string; onClick: () => void; testId: string }) {
  return (
    <motion.button
      type="button"
      onClick={onClick}
      whileTap={{ scale: 0.96 }}
      data-testid={testId}
      className="flex h-full items-center gap-[0.75rem] rounded-full border border-line-strong bg-surface-2/90 px-[1.75rem] text-[1.5rem] font-semibold text-text active:border-cyan"
    >
      <Icon className="size-[1.75rem] text-cyan" strokeWidth={2.25} aria-hidden />
      {label}
    </motion.button>
  );
}

/**
 * Cards and remixes are local selections until the player presses Play.
 */
export function Picker() {
  const picker = usePicker();
  const [scope, animate] = useAnimate<HTMLDivElement>();
  // A refused pick (rate limit, server busy): a short shake, no error text.
  useEffect(() => {
    if (picker.refused > 0 && scope.current) void animate(scope.current, { x: ["0rem", "-0.6rem", "0.6rem", "-0.3rem", "0rem"] }, { duration: 0.35 });
  }, [picker.refused, animate, scope]);
  return (
    <div ref={scope} className="flex h-full flex-col" data-testid="picker" data-view={picker.view}>
      <AnimatePresence mode="wait" initial={false}>
        {picker.view === "remix" ? <RemixBuilder key="remix" /> : <CardGrid key="cards" />}
      </AnimatePresence>
      <div className="mt-[1.5rem] flex h-[4.5rem] shrink-0 items-center justify-between">
        <div className="flex h-full gap-[1rem]">
          {picker.view === "cards" ? (
            <>
              <ControlButton icon={Shuffle} label="New prompts" onClick={picker.shuffle} testId="shuffle" />
              {picker.studiesAllowed && <ControlButton icon={Landmark} label="Art & landmarks" onClick={() => picker.showView("studies")} testId="open-studies" />}
              {picker.remixAllowed && <ControlButton icon={SlidersHorizontal} label="Mix your own" onClick={() => picker.showView("remix")} testId="open-remix" />}
            </>
          ) : (
            <ControlButton icon={ArrowLeft} label="Back to cards" onClick={() => picker.showView("cards")} testId="close-remix" />
          )}
        </div>
        <button type="button" onClick={picker.play} disabled={!picker.chosen || picker.sending}
          className="flex h-full min-w-[14rem] items-center justify-center gap-[0.8rem] rounded-full bg-cyan px-[2rem] text-[2rem] font-bold text-bg disabled:bg-surface-2 disabled:text-dim"
          data-testid="play-match"><Play className="size-[1.75rem] fill-current" aria-hidden />{picker.sending ? "Starting…" : "Play"}</button>
      </div>
    </div>
  );
}
