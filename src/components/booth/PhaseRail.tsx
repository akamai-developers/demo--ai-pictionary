import type { Phase } from "@/shared/protocol";

const STEPS: { phase: Phase; label: string }[] = [
  { phase: "pick", label: "Pick" },
  { phase: "draw", label: "Draw" },
  { phase: "judge", label: "Judge" },
  { phase: "vote", label: "Vote" },
  { phase: "reveal", label: "Reveal" },
];

/** Where the match is, like the sector lights on a timing screen. */
export function PhaseRail({ phase }: { phase: Phase }) {
  const current = phase === "gallery" ? STEPS.length - 1 : STEPS.findIndex((s) => s.phase === (phase === "countdown" ? "draw" : phase));
  return (
    <ol className="flex items-end gap-[0.5rem]" aria-label="Match phase" data-testid="phase-rail">
      {STEPS.map((step, i) => {
        const state = i < current ? "done" : i === current ? "now" : "next";
        return (
          <li key={step.phase} className="flex w-(--phase-step) flex-col gap-[0.4rem]" aria-current={state === "now" ? "step" : undefined}>
            <span
              className={[
                "font-mono text-[1.125rem] font-semibold uppercase leading-none tracking-[0.12em]",
                state === "now" ? "text-cyan" : state === "done" ? "text-muted" : "text-dim",
              ].join(" ")}
            >
              {phase === "countdown" && step.phase === "draw" ? "Ready" : step.label}
            </span>
            <span
              className={[
                "h-[0.3rem] rounded-full",
                state === "now" ? "bg-cyan shadow-[0_0_0.9rem_rgb(0_209_255/0.8)]" : state === "done" ? "bg-akamai-blue/60" : "bg-line-strong",
              ].join(" ")}
            />
          </li>
        );
      })}
    </ol>
  );
}
