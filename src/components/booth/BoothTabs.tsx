"use client";

import { useSyncExternalStore, type KeyboardEvent } from "react";

const TABS = ["arena", "architecture"] as const;
export type BoothTab = (typeof TABS)[number];

function subscribe(listener: () => void) {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

export function useBoothTab(): BoothTab {
  return useSyncExternalStore(subscribe, () => window.location.hash === "#architecture" ? "architecture" : "arena", () => "arena");
}

export function BoothTabs({ active }: { active: BoothTab }) {
  const navigate = (event: KeyboardEvent<HTMLButtonElement>) => {
    let next: BoothTab;
    if (event.key === "Home") next = "arena";
    else if (event.key === "End") next = "architecture";
    else if (event.key === "ArrowLeft" || event.key === "ArrowRight") next = active === "arena" ? "architecture" : "arena";
    else return;
    event.preventDefault();
    document.getElementById(`${next}-tab`)?.focus();
    window.location.hash = next;
  };

  return (
    <div role="tablist" aria-label="Booth views" className="flex shrink-0 items-center rounded-full border border-line-strong bg-bg/75 p-[0.2rem]" onPointerDown={(event) => event.stopPropagation()}>
      {TABS.map((tab) => (
        <button
          key={tab}
          id={`${tab}-tab`}
          role="tab"
          type="button"
          aria-selected={active === tab}
          aria-controls={`${tab}-panel`}
          tabIndex={active === tab ? 0 : -1}
          onKeyDown={navigate}
          onClick={() => { window.location.hash = tab; }}
          className="rounded-full px-[0.95rem] py-[0.4rem] text-[1.125rem] font-semibold leading-none text-muted hover:text-text focus-visible:outline-2 focus-visible:outline-cyan aria-selected:bg-cyan/15 aria-selected:text-cyan"
        >
          {tab === "arena" ? "Arena" : "Architecture"}
        </button>
      ))}
    </div>
  );
}
