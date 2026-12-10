"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { sendCommand } from "@/client/commands";
import type { Side } from "@/shared/protocol";
import { useArena } from "./arena-context";

interface Cast {
  matchId: string;
  side: Side;
  /** The last vote the server took for this match, to fall back to when a change is refused. */
  confirmed: Side | null;
}

export interface Vote {
  /** The side this screen voted for in the current match, or null. */
  mine: Side | null;
  vote(side: Side): void;
}

const VoteContext = createContext<Vote>({ mine: null, vote: () => undefined });

export function useVote(): Vote {
  return useContext(VoteContext);
}

/**
 * This screen's vote. A tap on a bay votes for it; the arena takes one vote
 * per device and lets it change. The booth's own tap ends the vote, so the
 * tap is the whole crowd.
 */
export function VoteProvider({ children }: { children: ReactNode }) {
  const matchId = useArena((s) => s.state.match?.matchId ?? null);
  const voting = useArena((s) => s.state.phase === "vote");
  const [cast, setCast] = useState<Cast | null>(null);
  const current = cast !== null && cast.matchId === matchId ? cast : null;

  const vote = useCallback(
    (side: Side) => {
      if (!matchId || !voting) return;
      const confirmed = current?.confirmed ?? null;
      setCast({ matchId, side, confirmed });
      void sendCommand({ type: "vote", matchId, side }).then((result) => {
        setCast((prev) => {
          if (!prev || prev.matchId !== matchId || prev.side !== side) return prev;
          if (result.ok) return { ...prev, confirmed: side };
          return prev.confirmed ? { ...prev, side: prev.confirmed } : null;
        });
      });
    },
    [matchId, voting, current],
  );

  const value = useMemo<Vote>(() => ({ mine: current?.side ?? null, vote }), [current, vote]);
  return <VoteContext.Provider value={value}>{children}</VoteContext.Provider>;
}
