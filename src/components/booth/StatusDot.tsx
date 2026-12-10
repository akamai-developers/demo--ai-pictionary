import type { ArenaMode } from "@/shared/protocol";

/** The source of the current match, or the next one while the picker is open. */
export function StatusDot({ mode }: { mode: ArenaMode | null }) {
  const color = mode === "live" ? "bg-live" : mode === "replay" ? "bg-replay" : "bg-dim";
  const glow =
    mode === "live" ? "shadow-[0_0_0.75rem_rgb(43_227_139/0.9)]" : mode === "replay" ? "shadow-[0_0_0.75rem_rgb(255_139_0/0.8)]" : "";
  const label = mode === "live" ? "Live" : mode === "replay" ? "Replay" : "Connecting";
  return (
    <span className="inline-flex shrink-0 items-center gap-[0.4rem] font-mono text-[1.125rem] leading-none text-muted" data-testid="status-dot" data-mode={mode ?? "unknown"} aria-label={label}>
      <span className={`size-[0.75rem] rounded-full ${color} ${glow} ${mode === "live" ? "pulse-soft" : ""}`} />
      {label}
    </span>
  );
}
