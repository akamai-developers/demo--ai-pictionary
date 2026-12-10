"use client";

import { useEffect, useState } from "react";
import { ARENA_TIMINGS } from "@config/arena";
import { useArena, useArenaClient } from "./arena-context";

/** Tick on server-second boundaries, including after reconnecting. */
function useSecondsToDeadline(limitMs: number): number {
  const arena = useArenaClient();
  const deadline = useArena((s) => s.state.endsAt);
  const [seconds, setSeconds] = useState(Math.ceil(limitMs / 1000));
  useEffect(() => {
    if (deadline === null) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const left = Math.max(0, deadline - arena.serverNow());
      setSeconds(Math.ceil(Math.min(limitMs, left) / 1000));
      if (left > 0) timer = setTimeout(tick, left % 1000 || 1000);
    };
    timer = setTimeout(tick, 0);
    return () => clearTimeout(timer);
  }, [arena, deadline, limitMs]);
  return seconds;
}

export function DrawingClock() {
  const seconds = useSecondsToDeadline(ARENA_TIMINGS.drawCapMs);
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return <span className="flex flex-col items-center gap-[0.25rem] tracking-normal text-muted" role="timer" aria-label="Drawing time remaining">
    <span className="text-[1.65rem] leading-none text-text">{time}</span>
    <span className="text-[1.125rem] leading-none">left</span>
  </span>;
}

export function MatchCountdown() {
  const seconds = Math.max(1, useSecondsToDeadline(ARENA_TIMINGS.countdownMs));
  return (
    <div className="match-countdown" data-testid="match-countdown">
      <span aria-hidden className="countdown-lane countdown-lane-a">A</span>
      <div className="countdown-clock" role="status" aria-live="polite" aria-atomic="true">
        <span>Drawing starts in</span>
        <strong key={seconds}>{seconds}</strong>
      </div>
      <span aria-hidden className="countdown-lane countdown-lane-b">B</span>
    </div>
  );
}
