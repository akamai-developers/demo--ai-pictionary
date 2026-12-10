"use client";

import { Pointer } from "lucide-react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArenaClient, type InitialArena } from "@/client/arena-client";
import { sendCommand } from "@/client/commands";
import { towerMarks, type RowMark } from "@/lib/payoff";
import { ArenaProvider, useArena } from "./arena-context";
import { BoothScreen } from "./BoothScreen";
import { BoothTabs, useBoothTab, type BoothTab } from "./BoothTabs";
import { FilmStrip } from "./FilmStrip";
import { GalleryFlight } from "./GalleryFlight";
import { IdleCursor } from "./IdleCursor";
import { OperatorPanel } from "./OperatorPanel";
import { PhaseRail } from "./PhaseRail";
import { PickerProvider } from "./picker-state";
import { PromptFlight } from "./PromptFlight";
import { Headline } from "./PromptHeadline";
import { Stage } from "./Stage";
import { StatusDot } from "./StatusDot";
import { TimingTower } from "./TimingTower";

/** A touch on the booth sends `wake` at most this often. It keeps the picker open and stops attract matches. */
const WAKE_EVERY_MS = 2_000;
/**
 * The leaderboard moves this long into the reveal, after the names flip
 * and the winner lands, so each beat reads on its own.
 */
const BOARD_DELAY_MS = 1_100;
const NO_MARKS: Record<string, RowMark> = {};

function useWake(): () => void {
  const last = useRef(0);
  return useCallback(() => {
    const now = Date.now();
    if (now - last.current < WAKE_EVERY_MS) return;
    last.current = now;
    void sendCommand({ type: "wake" });
  }, []);
}

/** The next prompt in line: one sent while a match was running. */
function UpNext() {
  const queue = useArena((s) => s.state.queue);
  return (
    <AnimatePresence>
      {queue.length > 0 && (
        <motion.div
          key="up-next"
          initial={{ opacity: 0, y: "-0.5rem" }}
          animate={{ opacity: 1, y: "0rem" }}
          exit={{ opacity: 0 }}
          className="flex min-w-0 max-w-[34rem] items-center gap-[0.75rem] rounded-full border border-line-strong bg-surface/80 px-[1.1rem] py-[0.55rem]"
          data-testid="up-next"
        >
          <span className="shrink-0 font-mono text-[1.125rem] font-semibold uppercase tracking-[0.12em] text-cyan">Next</span>
          <span className="truncate text-[1.25rem] font-semibold text-text">{queue[0].prompt}</span>
          {queue.length > 1 && <span className="shrink-0 font-mono text-[1.125rem] text-muted">+{queue.length - 1}</span>}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * During an attract match the screen looks like a match someone else
 * started. This says, at the top, that anyone can play: the next tap
 * opens the picker. Not during the vote: there a tap on a drawing is a
 * vote, and the Vote pills say so.
 */
function AttractCall() {
  const show = useArena(
    (s) => (s.state.match?.attract ?? false) && s.state.phase !== "pick" && s.state.phase !== "vote" && s.state.queue.length === 0,
  );
  return (
    <AnimatePresence>
      {show && (
        <motion.div
          key="attract-call"
          initial={{ opacity: 0, y: "-0.75rem", scale: 0.92 }}
          animate={{ opacity: 1, y: "0rem", scale: 1 }}
          exit={{ opacity: 0, scale: 0.95, transition: { duration: 0.2 } }}
          transition={{ type: "spring", stiffness: 320, damping: 24, delay: 0.25 }}
          className="flex items-center gap-[0.85rem] rounded-full border-[0.15rem] border-cyan/70 bg-cyan/10 py-[0.4rem] pl-[0.45rem] pr-[1.5rem] shadow-[0_0_2.25rem_-0.5rem_rgb(0_209_255/0.65)]"
          data-testid="attract-call"
        >
          <span className="relative grid size-[2.5rem] shrink-0 place-items-center">
            <span className="ripple absolute inset-0 rounded-full bg-cyan" aria-hidden />
            <span className="tap-bob relative grid size-full place-items-center rounded-full bg-cyan text-bg">
              <Pointer className="size-[1.45rem]" strokeWidth={2.5} aria-hidden />
            </span>
          </span>
          <span className="whitespace-nowrap text-[1.75rem] font-bold leading-none text-cyan">Tap anywhere to play</span>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function LivePhaseRail() {
  return <PhaseRail phase={useArena((s) => s.state.phase)} />;
}

/**
 * The leaderboard as the booth shows it. At a reveal it holds the old
 * order for a moment, then the two models that played light up and, after
 * a live match, the rows move to their new places.
 */
function LiveTower({ compact }: { compact: boolean }) {
  const rows = useArena((s) => s.state.leaderboard);
  const mode = useArena((s) => s.state.match?.source ?? s.state.mode);
  const change = useArena((s) => s.boardChange);
  const reveal = useArena((s) => s.state.match?.reveal ?? null);
  const revealKey = useArena((s) =>
    (s.state.phase === "reveal" || s.state.phase === "gallery") && s.state.match?.reveal ? s.state.match.matchId : null,
  );
  const settled = useArena((s) => s.settled.revealed && s.settled.matchId === s.state.match?.matchId);
  const [releasedFor, setReleasedFor] = useState<string | null>(null);

  useEffect(() => {
    if (!revealKey) return;
    const timer = setTimeout(() => setReleasedFor(revealKey), settled ? 0 : BOARD_DELAY_MS);
    return () => clearTimeout(timer);
  }, [revealKey, settled]);

  const released = revealKey !== null && releasedFor === revealKey;
  const fresh = change !== null && change.matchId !== null && change.matchId === revealKey;
  const shown = fresh && !released && change.before.length > 0 ? change.before : rows;
  const marks = released && reveal ? towerMarks(rows, fresh ? change.before : null, reveal) : NO_MARKS;
  return <TimingTower rows={shown} status={<StatusDot mode={mode} />} marks={marks} compact={compact} />;
}

function LiveFilmStrip({ compact }: { compact: boolean }) {
  const items = useArena((s) => s.state.gallery);
  const landingKey = useArena((s) => s.landing?.key ?? null);
  return <FilmStrip items={items} landingKey={landingKey} compact={compact} />;
}

interface BoothViews {
  brand: ReactNode;
  architecture: ReactNode;
}

function BoothShell({ brand, architecture, tab }: BoothViews & { tab: BoothTab }) {
  const phase = useArena((s) => s.state.phase);
  const matchId = useArena((s) => s.state.match?.matchId ?? null);
  const attract = useArena((s) => s.state.match?.attract ?? false);
  const mode = useArena((s) => s.state.mode);
  const connection = useArena((s) => s.connection);
  const wake = useWake();
  return (
    <BoothScreen
      data={{ phase, match: matchId ?? "", mode, attract: attract ? "1" : "0", connection }}
      onPointerDown={tab === "arena" && (attract || phase === "pick") ? wake : undefined}
      brand={brand}
      tabs={<BoothTabs active={tab} />}
      architecture={tab === "architecture" ? architecture : null}
      center={
        <>
          <UpNext />
          <AttractCall />
        </>
      }
      phaseRail={<LivePhaseRail />}
      prompt={<Headline />}
      stage={<Stage />}
      gallery={<LiveFilmStrip compact={phase !== "pick"} />}
      tower={<LiveTower compact={phase !== "pick"} />}
    />
  );
}

/**
 * The booth screen as a live view of the arena. It starts from the state
 * the server rendered into the page, then follows the event stream.
 * `brand` is rendered on the server: it checks for the logo file.
 */
export function BoothApp({ initial, seed, ...views }: BoothViews & { initial: InitialArena | null; seed: number }) {
  const tab = useBoothTab();
  const [client] = useState(() => new ArenaClient({ initial }));
  useEffect(() => {
    client.start();
    return () => client.stop();
  }, [client]);
  return (
    <MotionConfig reducedMotion="user">
      <ArenaProvider value={client}>
        <PickerProvider seed={seed}>
          <BoothShell {...views} tab={tab} />
        </PickerProvider>
        <div hidden={tab !== "arena"}>
          <PromptFlight />
          <GalleryFlight />
        </div>
        <OperatorPanel />
        <IdleCursor />
      </ArenaProvider>
    </MotionConfig>
  );
}
