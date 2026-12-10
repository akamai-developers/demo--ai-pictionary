import { BRAND } from "@config/brand";

/** Two overlapping squares: bay A and bay B. Our own mark, not a vendor logo. */
export function BayMark({ className = "size-[2.5rem]" }: { className?: string }) {
  return (
    <svg viewBox="0 0 40 40" className={`${className} shrink-0`} aria-hidden>
      <rect x="2" y="7" width="22" height="22" rx="4" className="fill-side-a" />
      <rect x="16" y="11" width="22" height="22" rx="4" className="fill-side-b mix-blend-screen" opacity="0.92" />
    </svg>
  );
}

/**
 * App name and platform, top left. With public/brand/akamai-logo.svg in
 * place, the official logo replaces the word "Akamai".
 */
export function BrandLockup({ logoSrc }: { logoSrc: string | null }) {
  return (
    <div className="flex items-center gap-[0.875rem]" data-testid="brand">
      <BayMark />
      <span className="text-[2rem] font-bold leading-none tracking-[-0.02em] text-text">{BRAND.name}</span>
      <span className="mx-[0.25rem] h-[1.75rem] w-px bg-line-strong" aria-hidden />
      {logoSrc ? (
        <span className="flex items-center gap-[0.5rem]">
          {/* eslint-disable-next-line @next/next/no-img-element -- a local SVG, no optimization needed */}
          <img src={logoSrc} alt="Akamai" className="h-[1.5rem] w-auto" />
          <span className="text-[1.25rem] font-semibold leading-none text-muted">Inference</span>
        </span>
      ) : (
        <span className="text-[1.25rem] font-semibold leading-none text-muted">{BRAND.platform}</span>
      )}
    </div>
  );
}
