"use client";

import { KeyRound, Play, SkipForward, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState, type FormEvent } from "react";
import { ARENA_RULES } from "@config/arena";
import { sendCommand, storedToken, storeToken, tokenIsPrivate, type CommandInput } from "@/client/commands";
import { GlassPanel } from "@/components/ui/GlassPanel";
import type { ArenaMode, CommandResult } from "@/shared/protocol";
import { useArena } from "./arena-context";

function resultText(result: CommandResult, command: CommandInput): string {
  // "forbidden" is a server with no token: its message says what to do, and no token would help.
  if (!result.ok) return result.error === "unauthorized" ? "This booth needs the admin token. Enter it below." : result.message;
  switch (result.result) {
    case "started":
      return "Drawing now.";
    case "queued":
      return `In line at number ${result.position}.`;
    case "skipped":
      return "Skipped.";
    case "mode-set":
      return command.type === "setMode" ? `${command.mode === "live" ? "Live" : "Replay"} mode is on.` : "Done.";
    default:
      return "Done.";
  }
}

function ModeButton({ mode, current, onPick }: { mode: ArenaMode; current: ArenaMode; onPick: (mode: ArenaMode) => void }) {
  const active = mode === current;
  return (
    <button
      type="button"
      onClick={() => onPick(mode)}
      aria-pressed={active}
      className={[
        "flex h-[3.25rem] flex-1 items-center justify-center gap-[0.6rem] rounded-[0.7rem] text-[1.375rem] font-semibold capitalize transition-colors",
        active ? "bg-text text-bg" : "text-muted hover:text-text",
      ].join(" ")}
      data-testid={`operator-mode-${mode}`}
    >
      <span className={`size-[0.7rem] rounded-full ${mode === "live" ? "bg-live" : "bg-replay"}`} aria-hidden />
      {mode}
    </button>
  );
}

/** The dialog itself. Mounted while the panel is open, so each opening starts fresh. */
function OperatorDialog({ onClose }: { onClose: () => void }) {
  const [prompt, setPrompt] = useState("");
  // What is typed now. A saved token is never put back in the field: it would sit in the page for anyone to read out.
  const [token, setToken] = useState("");
  const [askToken, setAskToken] = useState(false);
  const [saved, setSaved] = useState(() => storedToken() !== "");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const mode = useArena((s) => s.state.mode);
  const phase = useArena((s) => s.state.phase);
  const queued = useArena((s) => s.state.queue.length);
  const running = phase !== "pick";

  const run = async (command: CommandInput) => {
    setBusy(true);
    // The typed token, or the saved one (sendCommand adds it).
    const result = await sendCommand(command, { token: token.trim() || undefined });
    setBusy(false);
    setMessage(resultText(result, command));
    if (!result.ok && result.error === "unauthorized") setAskToken(true);
    if (result.ok && command.type === "custom") setPrompt("");
  };

  const submitPrompt = (event: FormEvent) => {
    event.preventDefault();
    const text = prompt.trim();
    if (text) void run({ type: "custom", prompt: text });
  };

  const saveToken = (event: FormEvent) => {
    event.preventDefault();
    const typed = token.trim();
    const kept = storeToken(typed);
    setSaved(kept);
    if (kept) setToken("");
    setMessage(!typed ? "Token removed." : kept ? "Token saved in this browser." : "Token kept until this panel closes. This page is not encrypted, so it is not saved.");
  };

  return (
    <motion.div
      className="fixed inset-0 z-[60] grid place-items-center bg-bg/75"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
      onPointerDown={(event) => {
        // Never wake the booth or vote from in here. A tap outside the panel closes it.
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
      data-testid="operator"
    >
      <motion.div initial={{ y: "1.5rem", scale: 0.97 }} animate={{ y: "0rem", scale: 1 }} transition={{ type: "spring", stiffness: 420, damping: 32 }}>
        <GlassPanel
          className="flex w-[46rem] flex-col gap-[1.5rem] border-line-strong bg-surface p-[2rem]"
          role="dialog"
          aria-modal="true"
          aria-label="Operator panel"
        >
          <header className="flex items-start justify-between gap-[1rem]">
            <div className="flex flex-col gap-[0.5rem]">
              <h2 className="text-[2rem] font-bold leading-none text-text">Operator</h2>
              <p className="font-mono text-[1.125rem] uppercase leading-none tracking-[0.08em] text-muted" data-testid="operator-status">
                {mode} · {phase} · {queued} in line
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="grid size-[3rem] place-items-center rounded-full text-muted hover:bg-white/10 hover:text-text"
              aria-label="Close"
            >
              <X className="size-[1.75rem]" aria-hidden />
            </button>
          </header>

          <form onSubmit={submitPrompt} className="flex flex-col gap-[0.6rem]">
            <label htmlFor="operator-prompt" className="text-[1.25rem] font-semibold text-text">
              Custom prompt
            </label>
            <div className="flex gap-[0.75rem]">
              <input
                id="operator-prompt"
                autoFocus
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                maxLength={ARENA_RULES.customPromptMaxChars}
                disabled={mode !== "live"}
                placeholder={mode === "live" ? "A penguin running a food truck" : "Needs live mode"}
                className="h-[3.5rem] min-w-0 flex-1 rounded-[0.7rem] border border-line-strong bg-bg px-[1rem] text-[1.375rem] text-text outline-none placeholder:text-dim focus:border-cyan disabled:opacity-50"
                data-testid="operator-prompt"
              />
              <button
                type="submit"
                disabled={busy || mode !== "live" || prompt.trim() === ""}
                className="flex h-[3.5rem] items-center gap-[0.5rem] rounded-[0.7rem] bg-cyan px-[1.25rem] text-[1.375rem] font-bold text-bg disabled:opacity-40"
                data-testid="operator-play"
              >
                <Play className="size-[1.4rem]" strokeWidth={2.5} aria-hidden />
                Play
              </button>
            </div>
            <p className="text-[1.125rem] text-muted">
              {mode === "live"
                ? `Up to ${ARENA_RULES.customPromptMaxChars} characters. It runs now, or after the current match.`
                : "Replay mode plays recorded matches only. Switch to live to draw a custom prompt."}
            </p>
          </form>

          <div className="flex gap-[1rem]">
            <div className="flex flex-1 flex-col gap-[0.6rem]">
              <span className="text-[1.25rem] font-semibold text-text">Mode</span>
              <div className="flex gap-[0.4rem] rounded-[0.9rem] border border-line-strong bg-bg p-[0.3rem]">
                <ModeButton mode="live" current={mode} onPick={(next) => void run({ type: "setMode", mode: next })} />
                <ModeButton mode="replay" current={mode} onPick={(next) => void run({ type: "setMode", mode: next })} />
              </div>
            </div>
            <div className="flex flex-col gap-[0.6rem]">
              <span className="text-[1.25rem] font-semibold text-text">Match</span>
              <button
                type="button"
                onClick={() => void run({ type: "skip" })}
                disabled={busy || !running}
                className="flex h-[3.85rem] items-center gap-[0.6rem] rounded-[0.9rem] border border-line-strong px-[1.25rem] text-[1.375rem] font-semibold text-text hover:border-cyan disabled:opacity-40"
                data-testid="operator-skip"
              >
                <SkipForward className="size-[1.5rem]" aria-hidden />
                Skip match
              </button>
            </div>
          </div>

          {(askToken || saved) && (
            <form onSubmit={saveToken} className="flex flex-col gap-[0.6rem]">
              <label htmlFor="operator-token" className="flex items-center gap-[0.5rem] text-[1.25rem] font-semibold text-text">
                <KeyRound className="size-[1.4rem] text-cyan" aria-hidden />
                Admin token
              </label>
              <div className="flex gap-[0.75rem]">
                <input
                  id="operator-token"
                  type="password"
                  autoComplete="off"
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                  placeholder={saved ? "Saved in this browser. Type a new one to replace it." : ""}
                  className="h-[3.5rem] min-w-0 flex-1 rounded-[0.7rem] border border-line-strong bg-bg px-[1rem] font-mono text-[1.25rem] text-text outline-none placeholder:font-sans placeholder:text-[1.125rem] placeholder:text-dim focus:border-cyan"
                  data-testid="operator-token"
                />
                <button type="submit" className="h-[3.5rem] rounded-[0.7rem] border border-line-strong px-[1.25rem] text-[1.375rem] font-semibold text-text hover:border-cyan">
                  {saved && token.trim() === "" ? "Remove" : "Save"}
                </button>
              </div>
              {!tokenIsPrivate() && (
                <p className="text-[1.125rem] text-muted" data-testid="operator-token-warning">
                  This page is not encrypted. Anyone on this network can read the token as it is sent. Use the panel on the booth computer.
                </p>
              )}
            </form>
          )}

          <p className="min-h-[1.75rem] text-[1.25rem] font-medium text-cyan" role="status" data-testid="operator-message">
            {message}
          </p>
          <p className="font-mono text-[1.125rem] text-dim">Ctrl+K or Cmd+K opens and closes this panel. Esc closes it.</p>
        </GlassPanel>
      </motion.div>
    </motion.div>
  );
}

/**
 * The hidden operator panel. Cmd+K or Ctrl+K opens and closes it, Escape
 * closes it. A custom prompt, skip the match, live or replay. When the
 * server has ADMIN_TOKEN set, the panel asks for it once and keeps it in
 * this browser, if the page is on https or on the booth computer itself.
 * With no ADMIN_TOKEN the commands work on the booth computer only.
 */
export function OperatorPanel() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((was) => !was);
      } else if (event.key === "Escape") {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return <AnimatePresence>{open && <OperatorDialog key="operator" onClose={() => setOpen(false)} />}</AnimatePresence>;
}
