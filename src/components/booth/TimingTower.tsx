"use client";

import { ChevronDown, ChevronUp } from "lucide-react";
import { motion } from "motion/react";
import type { ReactNode } from "react";
import { signedDelta, withAlpha, type RowMark } from "@/lib/payoff";
import type { LeaderboardRow } from "@/shared/protocol";
import { GlassPanel } from "@/components/ui/GlassPanel";

/**
 * Rows glide to their new places, quickly: a long move crosses other rows,
 * and the less time two rows share a spot, the cleaner it reads.
 */
const MOVE = { type: "spring", stiffness: 260, damping: 32 } as const;

function recordText(row: LeaderboardRow): string {
  return row.matches === 0 ? "No matches yet" : `${row.wins}W ${row.losses}L`;
}

/** Places gained or lost, on the rank box. */
function RankMove({ delta }: { delta: number }) {
  const up = delta > 0;
  const Icon = up ? ChevronUp : ChevronDown;
  return (
    <motion.span
      initial={{ scale: 0, opacity: 0 }}
      animate={{ scale: 1, opacity: 1 }}
      transition={{ type: "spring", stiffness: 420, damping: 18, delay: 0.25 }}
      className={`absolute -right-[0.55rem] -top-[0.55rem] grid size-[1.5rem] place-items-center rounded-full ${up ? "bg-match" : "bg-miss"} text-bg`}
      data-testid="rank-move"
      data-delta={delta}
    >
      <Icon className="size-[1.2rem]" strokeWidth={3.5} aria-hidden />
    </motion.span>
  );
}

function TowerRow({ row, mark, compact }: { row: LeaderboardRow; mark: RowMark | undefined; compact: boolean }) {
  const podium = row.rank <= 3;
  const won = mark?.result === "won";
  return (
    <motion.li
      layout="position"
      transition={{ layout: MOVE }}
      // Opaque rows: a row sliding past another covers it instead of mixing their text. The two rows
      // that just played slide over the rest.
      className={`relative flex min-w-0 items-center gap-[0.7rem] rounded-[0.5rem] px-[0.5rem] ${compact ? "h-full flex-1" : "h-[3.7rem] bg-[#0B111E] odd:bg-[#121825]"} ${mark ? "z-10" : ""}`}
      data-testid="leaderboard-row"
      data-model={row.modelId}
      data-mark={mark?.result ?? ""}
    >
      {mark && (
        <motion.span
          aria-hidden
          className="absolute inset-0 rounded-[0.5rem]"
          style={{ backgroundColor: withAlpha(row.accentColor, won ? 0.24 : 0.12), boxShadow: `inset 0 0 0 0.12rem ${withAlpha(row.accentColor, won ? 0.8 : 0.35)}` }}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.5 }}
        />
      )}
      <span
        className={[
          "relative grid shrink-0 place-items-center rounded-[0.4rem] font-mono text-[1.25rem] font-bold",
          compact ? "size-[1.85rem] bg-surface-2 text-muted" : `size-[2.5rem] ${podium ? "bg-text text-bg" : "bg-surface-2 text-text"}`,
        ].join(" ")}
      >
        {row.rank}
        {mark?.rankDelta ? <RankMove delta={mark.rankDelta} /> : null}
      </span>
      <span
        className="relative h-[2.4rem] w-[0.3rem] shrink-0 rounded-full"
        style={{ backgroundColor: row.accentColor, boxShadow: mark ? `0 0 0.8rem ${row.accentColor}` : undefined }}
        aria-hidden
      />
      <span className="relative flex min-w-0 flex-1 flex-col gap-[0.2rem]">
        <span className="truncate text-[1.3rem] font-semibold leading-tight text-text">{row.name}</span>
        {!compact && <span className="tabular truncate font-mono text-[1.125rem] leading-none text-muted">{recordText(row)}</span>}
      </span>
      <span className={`relative flex shrink-0 items-end ${compact ? "gap-[0.5rem]" : "flex-col gap-[0.2rem]"}`}>
        <span className="tabular font-mono text-[1.375rem] font-bold leading-tight text-text">{Math.round(row.rating)}</span>
        {mark && (
          <motion.span
            initial={{ opacity: 0, y: "0.4rem" }}
            animate={{ opacity: 1, y: "0rem" }}
            transition={{ duration: 0.35, delay: 0.2 }}
            className={`tabular font-mono text-[1.125rem] font-bold leading-none ${won ? "text-match" : "text-miss"}`}
            data-testid="rating-delta"
          >
            {mark.ratingDelta !== null ? signedDelta(mark.ratingDelta) : won ? "Won" : "Lost"}
          </motion.span>
        )}
      </span>
    </motion.li>
  );
}

/**
 * The leaderboard, styled as a timing tower. One row per model that can
 * play, current event only.
 * At a reveal, the two models that played light up, and after a live
 * match the rows glide to their new places with each rating change.
 */
export function TimingTower({ rows, status, marks = {}, compact = false }: { rows: readonly LeaderboardRow[]; status: ReactNode; marks?: Record<string, RowMark>; compact?: boolean }) {
  // In the lower third, show the leaders until the reveal gives the two competitors their ratings.
  const shown = compact ? (Object.keys(marks).length ? rows.filter((row) => marks[row.modelId]) : rows.slice(0, 2)) : rows;
  return (
    <GlassPanel className={`flex h-full overflow-hidden ${compact ? "items-center px-[0.75rem]" : "flex-col"}`} data-testid="leaderboard">
      <header className={compact ? "flex shrink-0 items-center gap-[0.3rem] border-r border-line pr-[0.6rem]" : "flex items-start justify-between border-b border-line px-[1.25rem] pb-[0.875rem] pt-[1rem]"}>
        <div className="flex flex-col gap-[0.35rem]">
          <h2 className={`font-bold uppercase leading-none tracking-[0.1em] ${compact ? "font-mono text-[1.125rem] text-muted" : "text-[1.5rem] text-text"}`}>Leaderboard</h2>
          {!compact && <p className="text-[1.125rem] leading-none text-muted">{rows.length} open models, Elo rating</p>}
        </div>
        {status}
      </header>
      <ol key={compact ? "strip" : "tower"} className={compact ? "flex h-full min-w-0 flex-1 items-center gap-[0.5rem] py-[0.25rem]" : "flex flex-1 flex-col justify-evenly px-[0.75rem] py-[0.5rem]"}>
        {shown.map((row) => (
          <TowerRow key={row.modelId} row={row} mark={marks[row.modelId]} compact={compact} />
        ))}
      </ol>
    </GlassPanel>
  );
}
