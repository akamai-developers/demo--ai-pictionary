/** Seconds with two decimals under 10s, one decimal above. Null shows as a blank slot. */
export function formatSeconds(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "--";
  const seconds = Math.max(0, ms) / 1000;
  return `${seconds < 10 ? seconds.toFixed(2) : seconds.toFixed(1)}s`;
}

/**
 * Whole numbers that never grow past five characters, so telemetry cells
 * keep their width: 1,029 then 12.3k then 123k then 1.23M.
 */
export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return "--";
  const value = Math.max(0, Math.round(n));
  if (value < 10_000) return value.toLocaleString("en-US");
  const k = value / 1000;
  // Compare before rounding: 99,999 must not print as "100.0k".
  if (k < 99.95) return `${k.toFixed(1)}k`;
  if (k < 999.5) return `${Math.round(k)}k`;
  const m = value / 1_000_000;
  if (m < 9.995) return `${m.toFixed(2)}M`;
  if (m < 99.95) return `${m.toFixed(1)}M`;
  return `${Math.round(m)}M`;
}
