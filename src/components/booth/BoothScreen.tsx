import type { ReactNode } from "react";
import { GridBackground } from "@/components/ui/GridBackground";
import "./BoothScreen.css";

/**
 * The booth screen grid: a fixed 120rem x 67.5rem canvas (1920 x 1080 at
 * 16px), centered in the viewport. Each region is a slot. `data` becomes
 * data-* attributes on the canvas, for tests and screenshots.
 */
export function BoothScreen({
  brand,
  tabs,
  architecture,
  center,
  phaseRail,
  prompt,
  stage,
  gallery,
  tower,
  data = {},
  onPointerDown,
}: {
  brand: ReactNode;
  tabs?: ReactNode;
  architecture?: ReactNode;
  center?: ReactNode;
  phaseRail: ReactNode;
  prompt: ReactNode;
  stage: ReactNode;
  gallery: ReactNode;
  tower: ReactNode;
  data?: Record<string, string>;
  onPointerDown?: () => void;
}) {
  const dataAttributes = Object.fromEntries(Object.entries(data).map(([key, value]) => [`data-${key}`, value]));
  return (
    <div
      className="fixed inset-0 flex cursor-default select-none items-center justify-center overflow-hidden [-webkit-tap-highlight-color:transparent]"
      onPointerDown={onPointerDown}
    >
      <GridBackground />
      <main
        className="booth-screen"
        data-layout={architecture ? "architecture" : data.match ? "match" : "lobby"}
        data-testid="booth"
        {...dataAttributes}
      >
        <header className="booth-header">
          {brand}
          {tabs}
          <div className="flex min-w-0 flex-1 justify-center">{!architecture && center}</div>
          {!architecture && phaseRail}
        </header>
        <section className="booth-arena" id="arena-panel" role="tabpanel" aria-labelledby="arena-tab" hidden={!!architecture}>
          <div className="booth-title">{prompt}</div>
          <div className="booth-stage">{stage}</div>
          <div className="booth-gallery">{gallery}</div>
          <aside className="booth-sidebar">
            <div className="booth-standings">{tower}</div>
          </aside>
        </section>
        <section className="booth-architecture" id="architecture-panel" role="tabpanel" aria-labelledby="architecture-tab" hidden={!architecture}>
          {architecture}
        </section>
      </main>
    </div>
  );
}
