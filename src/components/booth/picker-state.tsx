"use client";

import { createContext, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { CARDS_SHOWN, PROMPT_CARDS, SUBJECTS, TWISTS, dealCards, type PromptCard } from "@config/prompts";
import { sendCommand } from "@/client/commands";
import type { ArenaMode } from "@/shared/protocol";
import { useArena } from "./arena-context";

export type PickerView = "cards" | "studies" | "remix";

interface PickerData {
  /** Which opening of the picker this state belongs to. A new opening starts fresh. */
  session: number;
  view: PickerView;
  cards: readonly PromptCard[];
  subject: string | null;
  twist: string | null;
  /** The selected card, or a completed remix. Only Play submits it. */
  chosen: string | null;
  sending: boolean;
  /** Goes up each time the server refuses a pick, so the picker can shake. */
  refused: number;
}

export interface Picker extends PickerData {
  /** Remixes need the live API: a recording exists for almost no remix. */
  remixAllowed: boolean;
  studiesAllowed: boolean;
  play(): void;
  shuffle(): void;
  showView(view: PickerView): void;
  pickCard(card: PromptCard): void;
  pickSubject(id: string): void;
  pickTwist(id: string): void;
}

/** How long a sent pick waits for the match to start before the picker frees up again. */
const CHOSEN_TIMEOUT_MS = 4_000;

/** Seeded generator (mulberry32): the server render and the first client render deal the same cards. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Cards the arena can play as asked. In replay mode that is the cards with
 * a recording; any other pick would play a different prompt.
 */
export function cardPool(mode: ArenaMode, replayPrompts: readonly string[]): readonly PromptCard[] {
  if (mode === "live") return PROMPT_CARDS;
  const recorded = new Set(replayPrompts.map(normalize));
  const pool = PROMPT_CARDS.filter((card) => recorded.has(normalize(card.text)));
  return pool.length > 0 ? pool : PROMPT_CARDS;
}

function fresh(seed: number, session: number, pool: readonly PromptCard[]): PickerData {
  return {
    session,
    view: "cards",
    cards: dealCards(seededRandom(seed + session * 7919), CARDS_SHOWN, [], pool),
    subject: null,
    twist: null,
    chosen: null,
    sending: false,
    refused: 0,
  };
}

const PickerContext = createContext<Picker | null>(null);

export function usePicker(): Picker {
  const picker = useContext(PickerContext);
  if (!picker) throw new Error("usePicker needs a PickerProvider.");
  return picker;
}

/**
 * State of the prompt picker, shared by the headline (which previews a
 * remix) and the stage. Each time the arena opens the picker, it starts
 * fresh with a new deal.
 */
export function PickerProvider({ seed, children }: { seed: number; children: ReactNode }) {
  const session = useArena((s) => s.picks);
  const mode = useArena((s) => s.state.mode);
  const replayPrompts = useArena((s) => s.state.replayPrompts);
  const pool = useMemo(() => cardPool(mode, replayPrompts), [mode, replayPrompts]);
  const studies = useMemo(() => pool.filter((card) => card.study), [pool]);
  const remixAllowed = mode === "live";
  const [data, setData] = useState<PickerData | null>(null);
  const submitting = useRef(false);

  const current = useMemo<PickerData>(() => {
    const usable = data !== null && data.session === session && data.cards.every((card) => pool.includes(card));
    const base = usable ? data : fresh(seed, session, pool);
    if ((!remixAllowed && base.view === "remix") || (base.view === "studies" && !studies.length) || (base.chosen && base.chosen !== "remix" && !pool.some((c) => c.id === base.chosen))) return fresh(seed, session, pool);
    return base;
  }, [data, session, pool, seed, remixAllowed, studies]);

  const picker = useMemo<Picker>(() => {
    const play = () => {
      const { chosen, subject, twist } = current;
      if (!chosen || current.sending || submitting.current) return;
      const command = chosen === "remix" && subject && twist
        ? { type: "remix" as const, subjectId: subject, twistId: twist }
        : { type: "pick" as const, cardId: chosen };
      submitting.current = true;
      setData({ ...current, sending: true });
      void sendCommand(command).then((result) => {
        submitting.current = false;
        const release = () => setData((prev) => prev?.sending && prev.session === current.session && prev.chosen === chosen
          ? { ...prev, sending: false, chosen: result.ok ? null : chosen, refused: prev.refused + (result.ok ? 0 : 1) } : prev);
        if (result.ok && result.result === "started") setTimeout(release, CHOSEN_TIMEOUT_MS);
        else release();
      });
    };

    return {
      ...current,
      cards: current.view === "studies" ? studies : current.cards,
      studiesAllowed: studies.length > 0,
      remixAllowed,
      play,
      shuffle: () => {
        if (current.sending) return;
        setData({ ...current, chosen: null, cards: dealCards(Math.random, CARDS_SHOWN, current.cards.map((card) => card.id), pool) });
      },
      showView: (view) => {
        if (current.sending || (view === "remix" && !remixAllowed) || (view === "studies" && !studies.length)) return;
        setData({ ...current, view, chosen: null, subject: null, twist: null });
      },
      pickCard: (card) => {
        // From the newest state, not the one this callback was made with. A deal on its way out
        // (the grid animates away) still takes taps, and with its own old state a tap there put
        // the picker back in the view it had just left. A card the current view does not show is
        // not picked at all.
        setData((latest) => {
          const moved = latest !== data && latest !== null && latest.session === current.session;
          const base = moved ? latest : current;
          const shown = base.view === "studies" ? studies : base.view === "cards" ? base.cards : [];
          return base.sending || !shown.some((shownCard) => shownCard.id === card.id) ? base : { ...base, chosen: card.id };
        });
      },
      pickSubject: (id) => {
        if (!current.sending && SUBJECTS.some((s) => s.id === id)) setData({ ...current, subject: id, chosen: current.twist ? "remix" : null });
      },
      pickTwist: (id) => {
        if (!current.sending && TWISTS.some((t) => t.id === id)) setData({ ...current, twist: id, chosen: current.subject ? "remix" : null });
      },
    };
  }, [current, data, pool, studies, remixAllowed]);

  return <PickerContext.Provider value={picker}>{children}</PickerContext.Provider>;
}
