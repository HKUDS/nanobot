import { useEffect, useMemo, useState } from "react";

import { AgentActivityCluster } from "@/components/thread/AgentActivityCluster";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import { Button } from "@/components/ui/button";
import { formatToolCallTrace } from "@/lib/tool-traces";
import type { ToolProgressEvent, UIMessage } from "@/lib/types";

const SESSION_ID = "a1b2c3d4e5f6";
const ASYNC_RUNNING = `Process running. session_id: ${SESSION_ID}\nRuntime remaining: 120.0s\nElapsed: 1.0s\nInitial wait ended; session remains active.`;
const EXEC_COMMANDS = new Map([[SESSION_ID, "bun run test src/tests/trajectory-graph-model.test.ts"]]);
const STAGE_DELAYS_MS = [420, 440, 520, 640, 520, 580, 540, 580, 600, 580, 620, 720, 680, 620];
const TRAJECTORY_GROWTH_STAGE_COUNT = STAGE_DELAYS_MS.length + 1;

function buildStage(stage: number, tasks: number): { messages: UIMessage[]; active: boolean } {
  const r1: UIMessage = {
    id: "r1", role: "assistant", content: "", createdAt: 1000,
    reasoning: "Inspecting the trajectory graph rail geometry, stroke choreography, and live branch merge timing before updating the motion rhythm.",
    reasoningStreaming: stage === 0, isStreaming: stage === 0,
  };
  if (stage === 0) return { messages: [r1], active: true };

  const events: ToolProgressEvent[] = [
    { call_id: "c-list", name: "list_dir", arguments: { path: "webui/src/components/thread/activity" }, phase: "end" },
  ];
  if (stage >= 2) events.push({ call_id: "c-read-rail", name: "read_file", arguments: { path: "webui/src/components/thread/activity/TrajectoryGraphRail.tsx" }, phase: "end" });
  if (stage >= 3) {
    events.push(
      { call_id: "p-css", batch_id: "b-inspect", name: "read_file", arguments: { path: "webui/src/components/thread/activity/activity-shell.css" }, phase: stage >= 5 ? "end" : "start" },
      { call_id: "p-grep", batch_id: "b-inspect", name: "grep", arguments: { pattern: "trajectory-edge-fork" }, phase: stage >= 5 ? "end" : "start" },
      { call_id: "p-glob", batch_id: "b-inspect", name: "find_files", arguments: { glob: "webui/src/tests/trajectory*.ts" }, phase: stage >= 4 ? "end" : "start" },
    );
  }
  if (stage >= 6) {
    events.push(
      { call_id: "a-exec", name: "exec", arguments: { command: "bun run test src/tests/trajectory-graph-model.test.ts" }, phase: "end", result: ASYNC_RUNNING },
      { call_id: "a-sub-create", name: "subagent", arguments: { action: "create", label: "audit" }, phase: "end" },
    );
  }
  if (stage >= 7) events.push({ call_id: "m-read-shell", name: "read_file", arguments: { path: "webui/src/components/thread/activity/ThinkingReasoningShell.tsx" }, phase: "end" });
  if (stage >= 8) {
    events.push(
      { call_id: "a-sub-send", name: "subagent", arguments: { action: "send", label: "audit", message: "verify reduced motion" }, phase: "end" },
      { call_id: "m-grep-pulse", name: "grep", arguments: { pattern: "trajectory-node-pulse" }, phase: "end" },
    );
  }
  if (stage >= 9) events.push({ call_id: "a-sub-check", name: "subagent", arguments: { action: "check", label: "audit" }, phase: "end" });
  if (stage >= 10) events.push({ call_id: "a-exec-done", name: "exec_session", arguments: { session_id: SESSION_ID }, phase: "end", result: "All 4 trajectory tests passed.\nExit code: 0\nElapsed: 2.1s" });
  if (stage >= 11) {
    events.push({
      call_id: "t-typecheck-1", name: "exec", arguments: { command: "bun run typecheck" },
      phase: stage >= 12 ? "error" : "start",
      ...(stage >= 12 ? { error: "Exit code: 1\nTS2345: Argument of type 'number' is not assignable." } : {}),
    });
  }
  if (stage >= 13) {
    events.push({
      call_id: "t-typecheck-2", name: "exec", arguments: { command: "bun run typecheck" },
      phase: stage >= 14 ? "end" : "start",
      ...(stage >= 14 ? { result: "0 errors.\nExit code: 0\nElapsed: 1.4s" } : {}),
    });
  }

  for (let i = 0; i < tasks; i++) {
    events.push({
      call_id: `job-${i}`, name: "subagent", arguments: { action: "create", task: `Review section ${i + 1}` },
      phase: "end", result: `Subagent started (id: job-${i}).`,
    });
  }
  const traces = events.map((event) => formatToolCallTrace(event)!).filter(Boolean);
  return {
    messages: [r1, { id: "t1", role: "tool", kind: "trace", content: traces.at(-1) ?? "", traces, toolEvents: events, createdAt: 2000 }],
    active: stage < TRAJECTORY_GROWTH_STAGE_COUNT - 1,
  };
}

export function TrajectoryGrowthFixture({ parameters }: { parameters: URLSearchParams }) {
  const maxStage = TRAJECTORY_GROWTH_STAGE_COUNT - 1;
  const [stage, setStage] = useState(() => Math.max(0, Math.min(maxStage, Number(parameters.get("stage") ?? 0) || 0)));
  const [playing, setPlaying] = useState(parameters.has("autoplay"));
  const [dark, setDark] = useState(parameters.has("dark"));
  const [expanded, setExpanded] = useState(true);
  const [startedAt] = useState(() => Date.now() - 1000);

  useEffect(() => { document.documentElement.classList.toggle("dark", dark); }, [dark]);
  useEffect(() => {
    if (!playing || stage >= maxStage) {
      if (playing && stage >= maxStage) setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => setStage((s) => Math.min(s + 1, maxStage)), STAGE_DELAYS_MS[stage] ?? 550);
    return () => window.clearTimeout(timer);
  }, [playing, stage, maxStage]);

  const tasks = parameters.has("tasks") ? 10 : 0;
  const snapshot = useMemo(() => buildStage(stage, tasks), [stage, tasks]);

  return (
    <main className="mx-auto min-h-screen max-w-[600px] bg-background px-6 py-5 text-foreground">
      {!parameters.has("clean") ? (
        <nav aria-label="Growth controls" className="mb-4 flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => { setStage(0); setPlaying(true); }}>Play</Button>
          <Button variant="outline" size="sm" onClick={() => { setPlaying(false); setStage((s) => Math.min(s + 1, maxStage)); }}>Next</Button>
          <Button variant="outline" size="sm" onClick={() => { setPlaying(false); setStage(0); }}>Reset</Button>
          <Button variant="outline" size="sm" onClick={() => { setPlaying(false); setStage(maxStage); }}>Final</Button>
          <Button variant="ghost" size="sm" onClick={() => setDark((d) => !d)}>Theme</Button>
          <span data-testid="growth-stage-label" className="ms-auto font-mono text-xs text-muted-foreground">
            stage {stage}/{maxStage}
          </span>
        </nav>
      ) : null}
      <section data-testid="trajectory-capture-stage" aria-label="Trajectory growth stage" className="rounded-xl border border-border/60 bg-background px-4 py-3">
        <ExecSessionCommandsContext.Provider value={EXEC_COMMANDS}>
          <AgentActivityCluster
            messages={snapshot.messages}
            isTurnStreaming={snapshot.active}
            hasBodyBelow={false}
            startedAtMs={startedAt}
            expanded={expanded}
            onExpandedChange={setExpanded}
          />
        </ExecSessionCommandsContext.Provider>
      </section>
    </main>
  );
}
