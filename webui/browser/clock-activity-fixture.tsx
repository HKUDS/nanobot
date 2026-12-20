import { useEffect, useMemo, useState } from "react";

import { AgentActivityCluster } from "@/components/thread/AgentActivityCluster";
import { formatToolCallTrace } from "@/lib/tool-traces";
import type { ToolProgressEvent, UIMessage } from "@/lib/types";

type Mode = "timeline" | "waiting-live" | "collapsed-wait";

const READ_MS = Date.UTC(2026, 11, 18, 9, 52, 12);
const DONE_MS = Date.UTC(2026, 11, 18, 9, 52, 42);
const WOKE_MS = Date.UTC(2026, 11, 18, 9, 52, 50);

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;

function traceMsg(id: string, events: ToolProgressEvent[], createdAt: number): UIMessage {
  const traces = events.map((event) => formatToolCallTrace(event)!);
  return { id, role: "tool", kind: "trace", content: traces[0] ?? "", traces, toolEvents: events, createdAt };
}

function clockEnd(call_id: string, ms: number, sleep_seconds: number, elapsed_ms: number, interrupted = false): ToolProgressEvent {
  const stamp = utc(ms);
  return {
    call_id, name: "clock", phase: "end",
    arguments: sleep_seconds ? { sleep_seconds } : {},
    result: interrupted ? `Interrupted by pending input at ${stamp}` : stamp,
    started_at_ms: ms - elapsed_ms,
    elapsed_ms,
  };
}

export function ClockActivityFixture({ parameters }: { parameters: URLSearchParams }) {
  const initialMode = (parameters.get("mode") as Mode | null) ?? "timeline";
  const theme = parameters.get("theme") === "dark" ? "dark" : "light";
  const [mode, setMode] = useState<Mode>(initialMode);
  const [expanded, setExpanded] = useState(initialMode !== "collapsed-wait");
  const [anchorNow] = useState(() => Date.now());

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.style.colorScheme = theme;
  }, [theme]);

  const messages = useMemo<UIMessage[]>(() => {
    if (mode !== "timeline") {
      const startedAt = anchorNow - 12_000;
      return [
        { id: "r-live", role: "assistant", content: "", reasoning: "Waiting briefly before re-checking the background deploy status.", createdAt: startedAt - 2_000 },
        traceMsg("t-live", [
          { call_id: "read-1", name: "read_file", arguments: { path: "~/.nanobot/workspace/skills/herdr/SKILL.md" }, phase: "end" },
          { call_id: "clock-live", name: "clock", arguments: { sleep_seconds: 30 }, phase: "start", started_at_ms: startedAt },
        ], startedAt - 1_000),
      ];
    }
    return [
      { id: "r-main", role: "assistant", content: "", reasoning: "Locating LayerFS upstream and checking current turn budget.", createdAt: READ_MS - 34_000 },
      traceMsg("t-main", [
        { call_id: "read-1", name: "read_file", arguments: { path: "~/.nanobot/workspace/skills/herdr/SKILL.md" }, phase: "end" },
        { call_id: "rg-1", name: "rg", arguments: { args: ["-n", "swarm|layerfs", "wiki", "MEMORY.md"] }, phase: "end" },
        clockEnd("clock-read", READ_MS, 0, 0),
        { call_id: "exec-1", name: "exec", arguments: { command: "git status --short" }, phase: "end", result: "M nanobot/agent/tools/clock.py\nExit code: 0\nElapsed: 0.1s" },
        clockEnd("clock-done", DONE_MS, 30, 30_012),
        clockEnd("clock-woken", WOKE_MS, 60, 8_140, true),
        { call_id: "clock-err", name: "clock", arguments: { sleep_seconds: 9999 }, phase: "error", error: "Invalid parameters for tool 'clock': sleep_seconds must be <= 3600" },
      ], READ_MS - 33_000),
    ];
  }, [anchorNow, mode]);

  const live = mode !== "timeline";
  return (
    <main className="min-h-screen bg-background px-8 py-8 text-foreground">
      <div className="mx-auto max-w-2xl space-y-6">
        <nav className="flex flex-wrap gap-2 text-xs text-muted-foreground" aria-label="Fixture controls">
          {(["timeline", "waiting-live", "collapsed-wait"] as const).map((value) => (
            <button key={value} type="button" onClick={() => { setMode(value); setExpanded(value !== "collapsed-wait"); }} className="rounded-md border px-2 py-1">
              {value}
            </button>
          ))}
        </nav>
        <section aria-label="Clock activity" className="rounded-xl border border-border/60 bg-background px-5 py-4">
          <AgentActivityCluster
            messages={messages}
            isTurnStreaming={live}
            hasBodyBelow={false}
            startedAtMs={live ? anchorNow - 14_000 : READ_MS - 34_000}
            turnLatencyMs={live ? undefined : 38_000}
            expanded={expanded}
            onExpandedChange={setExpanded}
          />
        </section>
      </div>
    </main>
  );
}
