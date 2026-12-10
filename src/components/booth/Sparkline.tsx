import type { Side } from "@/shared/protocol";
import { SIDE_STYLE } from "./sides";

/** Tokens per second over time. Values are scaled to the tallest sample. */
export function Sparkline({ side, values }: { side: Side; values: readonly number[] }) {
  const width = 100;
  const height = 40;
  const max = Math.max(1, ...values);
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const points = values.map((v, i) => `${(i * step).toFixed(1)},${(height - 3 - (v / max) * (height - 6)).toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="h-[2.25rem] w-[4rem] shrink-0" aria-hidden>
      {values.length > 1 && (
        <polyline
          points={points}
          fill="none"
          className={SIDE_STYLE[side].stroke}
          strokeWidth="3"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
}
