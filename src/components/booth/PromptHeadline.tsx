"use client";

import { AnimatePresence, motion } from "motion/react";
import { useLayoutEffect, useRef } from "react";
import { BRAND } from "@config/brand";
import { SUBJECTS, TWISTS } from "@config/prompts";
import { useArena } from "./arena-context";
import { usePicker } from "./picker-state";

const EASE = [0.2, 0.9, 0.1, 1] as const;
/** Smallest size the fit will go to, for a 120-character operator prompt. */
const MIN_REM = 2.25;

/**
 * Starting size by length. Card and remix prompts (40 characters at most)
 * get the full 4.5rem on one line. Longer operator prompts step down, and
 * the layout effect below shrinks further if the text still overflows.
 */
export function promptRem(prompt: string): number {
  const length = [...prompt].length;
  if (length <= 46) return 4.5;
  if (length <= 56) return 3.75;
  if (length <= 66) return 3.25;
  return 2.75;
}

/** Classes of the match prompt. The card-to-headline flight (PromptFlight.tsx) builds its copy with the same ones. */
export const PROMPT_LINE_CLASS = "display-condensed max-w-full text-center font-bold leading-[1.04] tracking-[-0.015em] text-balance text-text";

/** Shrinks the prompt from its starting size until it fits its box. */
export function fitPrompt(el: HTMLElement, box: HTMLElement, base: number): void {
  let size = base;
  el.style.fontSize = `${size}rem`;
  while ((el.scrollWidth > box.clientWidth + 1 || el.scrollHeight > box.clientHeight + 1) && size > MIN_REM) {
    size = Math.max(MIN_REM, size - 0.25);
    el.style.fontSize = `${size}rem`;
  }
}

/** The match prompt, as large as fits in the headline box. */
function PromptLine({ prompt }: { prompt: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const base = promptRem(prompt);

  useLayoutEffect(() => {
    const el = ref.current;
    const box = el?.parentElement;
    if (!el || !box) return;
    const fit = () => {
      if (box.clientWidth && box.clientHeight) fitPrompt(el, box, base);
    };
    fit();
    void document.fonts?.ready.then(fit);
    const resize = new ResizeObserver(fit);
    resize.observe(box);
    return () => resize.disconnect();
  }, [base, prompt]);

  return (
    <h1 ref={ref} className={PROMPT_LINE_CLASS} style={{ fontSize: `${base}rem` }} data-testid="prompt-text">
      {prompt}
    </h1>
  );
}

function PickLine() {
  return (
    <>
      <h1 className="display-condensed text-[4.25rem] font-bold leading-none tracking-[-0.015em] text-text">Pick a prompt</h1>
      <p className="mt-[0.7rem] text-[1.375rem] font-medium leading-none text-muted">{BRAND.tagline}</p>
    </>
  );
}

/** The remix as it is built: the parts not picked yet stay dim. */
function RemixLine({ subjectId, twistId }: { subjectId: string | null; twistId: string | null }) {
  const subject = SUBJECTS.find((s) => s.id === subjectId);
  const twist = TWISTS.find((t) => t.id === twistId);
  return (
    <>
      <h1 className="display-condensed text-[4.25rem] font-bold leading-none tracking-[-0.015em]" data-testid="remix-preview">
        <span className={subject ? "text-text" : "text-dim"}>{subject ? subject.phrase : "A subject"}</span>{" "}
        <span className={twist ? "text-cyan" : "text-dim"}>{twist ? twist.label : "with a twist"}</span>
      </h1>
      <p className="mt-[0.7rem] text-[1.375rem] font-medium leading-none text-muted">Build your own prompt</p>
    </>
  );
}

/**
 * The first thing a passerby reads. In pick it asks for a prompt (or shows
 * the remix being built). Once play starts, it shows the match prompt.
 */
export function Headline() {
  const phase = useArena((s) => s.state.phase);
  const prompt = useArena((s) => s.state.match?.prompt ?? null);
  const matchId = useArena((s) => s.state.match?.matchId ?? null);
  const picker = usePicker();

  let key: string;
  let content: React.ReactNode;
  if (phase !== "pick" && prompt) {
    key = `match-${matchId}`;
    content = <PromptLine prompt={prompt} />;
  } else if (picker.view === "remix") {
    key = "remix";
    content = <RemixLine subjectId={picker.subject} twistId={picker.twist} />;
  } else {
    key = "pick";
    content = <PickLine />;
  }

  return (
    <div className="relative h-full overflow-hidden" data-testid="prompt">
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={key}
          className="absolute inset-0 flex flex-col items-center justify-center"
          initial={{ opacity: 0, y: "1.25rem", scale: 0.985 }}
          animate={{ opacity: 1, y: "0rem", scale: 1 }}
          exit={{ opacity: 0, y: "-1rem", transition: { duration: 0.18, ease: "easeIn" } }}
          transition={{ duration: 0.45, ease: EASE }}
        >
          {content}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}
