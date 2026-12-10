"use client";

import { useEffect, useRef } from "react";
import { COLORS } from "@config/brand";
import { noWinner } from "@/lib/payoff";
import { useArena, useArenaClient } from "./arena-context";
import { burst } from "./confetti";
import { WINNER_DELAY_S } from "./Verdict";

/**
 * A canvas over the stage. When a winner is revealed, confetti bursts from
 * the winning drawing in the winner's color. Not for a reveal that was
 * already on screen when the page connected, and not when neither side
 * finished.
 */
export function Confetti() {
  const client = useArenaClient();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fireFor = useArena((s) => {
    const match = s.state.match;
    if (s.state.phase !== "reveal" || !match?.reveal || noWinner(match.reveal)) return null;
    if (s.settled.revealed && s.settled.matchId === match.matchId) return null;
    return match.matchId;
  });

  useEffect(() => {
    if (!fireFor) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    let stop: (() => void) | null = null;
    const timer = setTimeout(() => {
      const canvas = canvasRef.current;
      const reveal = client.getSnapshot().state.match?.reveal;
      if (!canvas || !reveal) return;
      const paper = document.querySelector(`[data-testid="paper-${reveal.winner}"]`);
      if (!paper) return;
      const box = canvas.getBoundingClientRect();
      const rect = paper.getBoundingClientRect();
      const accent = reveal[reveal.winner].accentColor;
      stop = burst({
        canvas,
        target: { left: rect.left - box.left, top: rect.top - box.top, width: rect.width, height: rect.height },
        colors: [accent, accent, COLORS.gold, "#FFFFFF", COLORS.cyan, COLORS.orange],
        rem: parseFloat(getComputedStyle(document.documentElement).fontSize) || 16,
      });
    }, WINNER_DELAY_S * 1000);
    return () => {
      clearTimeout(timer);
      stop?.();
    };
  }, [client, fireFor]);

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none absolute -inset-x-[6.25rem] -top-[11rem] bottom-0 z-30 h-[calc(100%+11rem)] w-[calc(100%+12.5rem)]"
      aria-hidden
      data-testid="confetti"
      data-fired={fireFor ?? ""}
    />
  );
}
