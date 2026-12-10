import fs from "node:fs";
import path from "node:path";
import { connection } from "next/server";
import { Suspense, type ReactNode } from "react";
import { BRAND } from "@config/brand";
import { Architecture } from "@/components/booth/Architecture";
import { BoothApp } from "@/components/booth/BoothApp";
import { BoothScale } from "@/components/booth/BoothScale";
import { BoothScreen } from "@/components/booth/BoothScreen";
import { BrandLockup } from "@/components/booth/BrandLockup";
import { FilmStrip } from "@/components/booth/FilmStrip";
import { PhaseRail } from "@/components/booth/PhaseRail";
import { StatusDot } from "@/components/booth/StatusDot";
import { TimingTower } from "@/components/booth/TimingTower";
import { arenaReady, getArena } from "@/server/arena";
import { leaderboardRows } from "@/server/board";

/** True when the official logo file is in public/brand. Checked at build time, like every public file. */
function hasBrandLogo(): boolean {
  return fs.existsSync(path.join(process.cwd(), "public", BRAND.logoPath));
}

/**
 * The booth, live. The arena's current state is rendered into the page so
 * the first paint already shows the right phase, board, and drawings. The
 * client then follows the event stream.
 */
async function LiveBooth({ brand }: { brand: ReactNode }) {
  await connection();
  const arena = getArena();
  await arenaReady(arena);
  const initial = { state: arena.snapshot(), now: arena.now() };
  return (
    <BoothApp
      initial={initial}
      seed={Math.floor(initial.now / 1000)}
      brand={brand}
      architecture={<Architecture />}
    />
  );
}

/** The frame with empty regions, shown for the moment before the live booth streams in. */
function BoothFrame({ brand }: { brand: ReactNode }) {
  return (
    <BoothScreen
      brand={brand}
      phaseRail={<PhaseRail phase="pick" />}
      prompt={null}
      stage={null}
      gallery={<FilmStrip items={[]} />}
      tower={<TimingTower rows={leaderboardRows(new Map())} status={<StatusDot mode={null} />} />}
    />
  );
}

export default function BoothPage() {
  const brand = <BrandLockup logoSrc={hasBrandLogo() ? BRAND.logoPath : null} />;
  return (
    <>
      <BoothScale />
      <Suspense fallback={<BoothFrame brand={brand} />}>
        <LiveBooth brand={brand} />
      </Suspense>
    </>
  );
}
