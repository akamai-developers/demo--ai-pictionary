import Link from "next/link";
import { BRAND } from "@config/brand";

/** Any URL that matches no route. Normal 16px rem, not the booth's scaled one. */
export default function NotFound() {
  return (
    <main className="grid min-h-dvh place-items-center bg-bg p-6 text-text">
      <div className="flex max-w-md flex-col items-center gap-5 text-center">
        <p className="font-mono text-sm uppercase tracking-[0.2em] text-cyan">404</p>
        <h1 className="text-3xl font-bold">Nothing to see here.</h1>
        <p className="text-muted">This page does not exist.</p>
        <Link href="/" className="rounded-full bg-akamai-blue px-6 py-3 font-semibold text-bg">
          Back to {BRAND.name}
        </Link>
      </div>
    </main>
  );
}
