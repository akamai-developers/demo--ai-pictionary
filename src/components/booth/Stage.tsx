"use client";

import { AnimatePresence, motion, type Variants } from "motion/react";
import { useState } from "react";
import type { ClientSnapshot } from "@/client/arena-client";
import type { Side } from "@/shared/protocol";
import { ArenaProvider, useArena, useArenaClient, type ArenaSource } from "./arena-context";
import { Confetti } from "./Confetti";
import { DrawingBay } from "./DrawingBay";
import { MatchCountdown } from "./MatchCountdown";
import { Picker } from "./Picker";
import { TelemetryStrip } from "./TelemetryStrip";
import { VoteBar } from "./Vote";
import { VoteProvider } from "./vote-state";
import { VsSeam } from "./VsSeam";

const EASE = [0.2, 0.9, 0.1, 1] as const;

function bayVariants(side: Side): Variants {
  const from = side === "a" ? "-6rem" : "6rem";
  return {
    enter: { opacity: 0, x: from },
    shown: { opacity: 1, x: "0rem", transition: { duration: 0.6, ease: EASE, delay: side === "a" ? 0.05 : 0.12 } },
    leave: { opacity: 0, scale: 0.97, transition: { duration: 0.3, ease: "easeIn" } },
  };
}

const strip: Variants = {
  enter: { opacity: 0, y: "1rem" },
  shown: { opacity: 1, y: "0rem", transition: { duration: 0.45, ease: EASE, delay: 0.3 } },
  leave: { opacity: 0, transition: { duration: 0.2 } },
};

/** The telemetry strip steps aside while the vote bar takes its row. */
function StripRow({ side }: { side: Side }) {
  const voting = useArena((s) => s.state.phase === "vote");
  return (
    <motion.div variants={strip}>
      <motion.div
        initial={false}
        animate={voting ? { opacity: 0, y: "0.75rem" } : { opacity: 1, y: "0rem" }}
        // Out before the vote bar comes in; back after it has gone. They share a row, so they never overlap.
        transition={{ duration: voting ? 0.2 : 0.45, ease: EASE, delay: voting ? 0 : 0.22 }}
        aria-hidden={voting}
      >
        <TelemetryStrip side={side} />
      </motion.div>
    </motion.div>
  );
}

function BayColumn({ side }: { side: Side }) {
  return (
    <motion.div variants={bayVariants(side)} className="flex w-(--paper-size) shrink-0 flex-col gap-(--strip-gap)">
      <DrawingBay side={side} />
      <StripRow side={side} />
    </motion.div>
  );
}

/**
 * The arena as the match on stage last saw it. Back in `pick` the arena
 * drops the match, but the bays are still fading out: read live, the names
 * would flip back to "Mystery model" and the seam back to VS mid-fade.
 * While the arena is in `pick`, this keeps the last snapshot of the match.
 */
class HeldArena implements ArenaSource {
  private held: ClientSnapshot | null = null;

  constructor(private readonly live: ArenaSource) {}

  getSnapshot = (): ClientSnapshot => {
    const snapshot = this.live.getSnapshot();
    if (snapshot.state.phase === "pick") return this.held ?? snapshot;
    this.held = snapshot;
    return snapshot;
  };

  getServerSnapshot = (): ClientSnapshot => this.live.getServerSnapshot();

  subscribe = (listener: () => void): (() => void) => this.live.subscribe(listener);

  serverNow = (): number => this.live.serverNow();
}

/**
 * The middle of the screen. In `pick` it is the prompt picker. From `draw`
 * on it is bay A, the VS seam, and bay B. The picker fades out while the
 * bays slide in from the sides; at the end of a match they swap back, the
 * bays showing the finished match until they are gone.
 */
export function Stage() {
  const live = useArenaClient();
  const [held] = useState(() => new HeldArena(live));
  const phase = useArena((s) => s.state.phase);
  return (
    <div className="relative h-full" data-testid="stage">
      <AnimatePresence initial={false}>
        {phase === "pick" ? (
          <motion.div
            key="picker"
            className="absolute left-0 top-(--picker-offset) h-[43.5rem] w-[91.5rem]"
            initial={{ opacity: 0, y: "1rem" }}
            animate={{ opacity: 1, y: "0rem", transition: { duration: 0.45, ease: EASE, delay: 0.15 } }}
            exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.25, ease: "easeIn" } }}
          >
            <Picker />
          </motion.div>
        ) : phase === "countdown" ? (
          <motion.div key="countdown" className="absolute inset-0" exit={{ opacity: 0, transition: { duration: 0.2 } }}>
            <MatchCountdown />
          </motion.div>
        ) : (
          <motion.div key="arena" className="absolute left-0 top-(--match-offset) flex h-(--match-height) w-[117rem] items-start justify-center" initial="enter" animate="shown" exit="leave">
            <ArenaProvider value={held}>
              <VoteProvider>
                <div className="relative flex h-full">
                  <BayColumn side="a" />
                  <VsSeam />
                  <BayColumn side="b" />
                  <VoteBar />
                  <Confetti />
                </div>
              </VoteProvider>
            </ArenaProvider>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
