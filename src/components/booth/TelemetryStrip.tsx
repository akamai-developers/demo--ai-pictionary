"use client";

import { Trophy } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import type { ClientSnapshot } from "@/client/arena-client";
import { GlassPanel } from "@/components/ui/GlassPanel";
import { formatCount, formatSeconds } from "@/lib/format";
import { noWinner, readableOn } from "@/lib/payoff";
import type { DrawStatus, Side, Telemetry } from "@/shared/protocol";
import { useArena, useArenaClient } from "./arena-context";
import { Sparkline } from "./Sparkline";
import { SIDE_STYLE } from "./sides";
import { WINNER_DELAY_S } from "./Verdict";

/** Short on purpose: the pill has room for eight characters. The bay itself says "Did not finish". */
const STATUS_LABEL: Record<DrawStatus, string> = {
  connecting: "Starting",
  thinking: "Thinking",
  drawing: "Drawing",
  done: "Done",
  dnf: "DNF",
};

const RUNNING: ReadonlySet<DrawStatus> = new Set<DrawStatus>(["connecting", "thinking", "drawing"]);

/**
 * Telemetry arrives four times a second. The timer runs on between
 * readings, but never more than this far past the last one, so a stalled
 * or frozen stream cannot run the clock away.
 */
const EXTRAPOLATE_MS = 400;

function StatusPill({ side, status, winnerAccent, instant }: { side: Side; status: DrawStatus; winnerAccent: string | null; instant: boolean }) {
  const s = SIDE_STYLE[side];
  return (
    <span className="relative shrink-0" data-testid={`status-${side}`} data-status={winnerAccent ? "winner" : status}>
      <span
        className={`flex h-[2.5rem] w-[8rem] items-center justify-center gap-[0.5rem] rounded-full ${s.bgSoft} font-mono text-[1.125rem] font-semibold uppercase tracking-[0.06em] ${s.text}`}
      >
        <span className={`size-[0.6rem] shrink-0 rounded-full ${s.bg} ${RUNNING.has(status) ? "pulse-soft" : ""}`} aria-hidden />
        {STATUS_LABEL[status]}
      </span>
      <AnimatePresence>
        {winnerAccent && (
          // Lands with the winner plate, after the names flip.
          <motion.span
            key="winner"
            className="absolute inset-0 flex items-center justify-center gap-[0.45rem] rounded-full font-mono text-[1.125rem] font-bold uppercase tracking-[0.06em]"
            style={{ backgroundColor: winnerAccent, color: readableOn(winnerAccent) }}
            initial={instant ? false : { opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.2 } }}
            transition={{ type: "spring", stiffness: 420, damping: 20, delay: instant ? 0 : WINNER_DELAY_S }}
          >
            <Trophy className="size-[1.2rem]" strokeWidth={2.5} aria-hidden />
            Winner
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}

function Metric({ label, children, className = "" }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`flex shrink-0 flex-col gap-[0.35rem] ${className}`}>
      <span className="font-mono text-[1.125rem] uppercase leading-none tracking-[0.06em] text-muted">{label}</span>
      <span className="tabular font-mono text-[1.5rem] font-bold leading-none text-text">{children}</span>
    </div>
  );
}

export type LiveKind = "time" | "tokens";

/**
 * The numbers a side shows. From the reveal on, the reveal card's own: after
 * a live retry, the side's timer also counted the model that failed.
 */
function sideTelemetry(snapshot: ClientSnapshot, side: Side): Telemetry | null {
  const match = snapshot.state.match;
  return match?.reveal?.[side].telemetry ?? match?.sides[side].telemetry ?? null;
}

function liveText(snapshot: ClientSnapshot, side: Side, kind: LiveKind, now: number, shownTokens: number): string {
  const state = snapshot.state.match?.sides[side];
  const telemetry = sideTelemetry(snapshot, side);
  if (kind === "tokens") return formatCount(shownTokens);
  if (!state || !telemetry) return formatSeconds(null);
  const at = snapshot.telemetryAt[side];
  const running = snapshot.state.phase === "draw" && RUNNING.has(state.status) && at > 0;
  return formatSeconds(telemetry.elapsedMs + (running ? Math.min(EXTRAPOLATE_MS, Math.max(0, now - at)) : 0));
}

/**
 * A number that changes every frame: the elapsed time runs smoothly and
 * the token count rolls up. A frame loop writes the text straight into the
 * DOM; React renders it once.
 */
function LiveNumber({ side, kind }: { side: Side; kind: LiveKind }) {
  const client = useArenaClient();
  const ref = useRef<HTMLSpanElement>(null);
  const [initial] = useState(() => {
    const tokens = sideTelemetry(client.getSnapshot(), side)?.tokens ?? 0;
    return liveText(client.getSnapshot(), side, kind, 0, tokens);
  });

  useEffect(() => {
    let frame = 0;
    let shown = Number.NaN;
    let text = ref.current?.textContent ?? "";
    const tick = () => {
      const snapshot = client.getSnapshot();
      const target = sideTelemetry(snapshot, side)?.tokens ?? 0;
      // Roll toward the new count; jump when it resets or drops a lot (a new match, a corrected estimate).
      if (Number.isNaN(shown) || target < shown - 50) shown = target;
      else shown += (target - shown) * 0.25;
      if (Math.abs(target - shown) < 0.5) shown = target;
      const next = liveText(snapshot, side, kind, Date.now(), shown);
      if (next !== text && ref.current) {
        ref.current.textContent = next;
        text = next;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [client, side, kind]);

  return <span ref={ref}>{initial}</span>;
}

/**
 * Live numbers under a bay. Every value is at most five characters, so the
 * cells have fixed widths and nothing shifts while the numbers tick.
 */
export function TelemetryStrip({ side }: { side: Side }) {
  const status = useArena((s) => s.state.match?.sides[side].status ?? "connecting");
  const ttft = useArena((s) => s.state.match?.reveal?.[side].telemetry.ttftMs ?? s.state.match?.sides[side].telemetry.ttftMs ?? null);
  const tokensPerSec = useArena((s) => s.state.match?.reveal?.[side].telemetry.tokensPerSec ?? s.state.match?.sides[side].telemetry.tokensPerSec ?? 0);
  const samples = useArena((s) => s.traces[side].samples);
  const settled = useArena((s) => s.settled.revealed && s.settled.matchId === s.state.match?.matchId);
  const winnerAccent = useArena((s) => {
    const reveal = s.state.match?.reveal;
    const showing = s.state.phase === "reveal" || s.state.phase === "gallery";
    return showing && reveal && reveal.winner === side && !noWinner(reveal) ? reveal[side].accentColor : null;
  });
  return (
    <GlassPanel className="flex h-(--strip-height) items-center justify-between overflow-hidden px-[1rem] opacity-85" data-testid={`telemetry-${side}`}>
      <StatusPill side={side} status={status} winnerAccent={winnerAccent} instant={settled} />
      <Metric label="TTFT" className="w-[4.6rem]">
        {formatSeconds(ttft)}
      </Metric>
      <Metric label="Time" className="w-[4.6rem]">
        <LiveNumber side={side} kind="time" />
      </Metric>
      <Metric label="Tokens" className="w-[4.6rem]">
        <LiveNumber side={side} kind="tokens" />
      </Metric>
      <Metric label="Tok/s" className="w-[3.8rem]">
        {formatCount(tokensPerSec)}
      </Metric>
      <Sparkline side={side} values={samples} />
    </GlassPanel>
  );
}
