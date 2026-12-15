import { describe, expect, it } from "vitest";

import type { FileEditSummary } from "@/components/thread/activity/FileEditRow";
import {
  buildTrajectoryGraph,
  describeLiveTrajectoryActivity,
} from "@/components/thread/activity/trajectory-graph-model";
import i18n from "@/i18n";
import type { CliAppInfo, ToolProgressEvent, UIMessage } from "@/lib/types";

const EMPTY_EDITS = new Map<string, FileEditSummary[]>();
const EMPTY_CLI = new Map<string, CliAppInfo>();

const BLENDER_CLI: CliAppInfo = {
  name: "blender",
  display_name: "Blender",
  category: "3d",
  description: "3D creation",
  requires: "",
  source: "harness",
  entry_point: "cli-anything-blender",
  install_supported: true,
  installed: true,
  available: true,
  status: "installed",
  logo_url: "https://example.invalid/blender.svg",
  brand_color: "#E87D0D",
  skill_installed: true,
};

function traceMessage(
  id: string,
  toolEvents: ToolProgressEvent[],
  traces: string[] = [],
  createdAt = 1,
): UIMessage {
  return {
    id,
    role: "tool",
    kind: "trace",
    content: traces.at(-1) ?? "",
    traces,
    toolEvents,
    createdAt,
  };
}

function reasoningMessage(id: string, reasoning: string, streaming = false, createdAt = 1): UIMessage {
  return {
    id,
    role: "assistant",
    content: "",
    reasoning,
    reasoningStreaming: streaming,
    isStreaming: streaming,
    createdAt,
  };
}

function build(
  messages: UIMessage[],
  options: {
    active?: boolean;
    outcome?: "stopped";
    edits?: Map<string, FileEditSummary[]>;
    cliApps?: Map<string, CliAppInfo>;
    knownSubagentTaskIds?: ReadonlySet<string>;
  } = {},
) {
  return buildTrajectoryGraph(
    messages,
    options.edits ?? EMPTY_EDITS,
    options.active ?? false,
    options.outcome,
    options.cliApps ?? EMPTY_CLI,
    options.knownSubagentTaskIds,
  );
}

describe("trajectory-graph-model", () => {
  it("fans out parallel tool batches (batch_id) onto parallel lanes and converges cleanly back to Lane 0", () => {
    const batchEvents: ToolProgressEvent[] = [
      {
        call_id: "c1",
        batch_id: "b1",
        name: "read_file",
        arguments: { path: "src/a.ts" },
        phase: "end",
      },
      {
        call_id: "c2",
        batch_id: "b1",
        name: "read_file",
        arguments: { path: "src/b.ts" },
        phase: "end",
      },
      {
        call_id: "c3",
        batch_id: "b1",
        name: "grep",
        arguments: { pattern: "needle" },
        phase: "end",
      },
      {
        call_id: "c4",
        name: "list_dir",
        arguments: { path: "src" },
        phase: "end",
      },
    ];
    const settled = build([
      reasoningMessage("r1", "Plan parallel reads", false, 1),
      traceMessage("t1", batchEvents, [], 2),
    ]);

    expect(settled.hasBranches).toBe(true);
    expect(settled.maxLane).toBe(2);
    expect(settled.hasLeadingParallel).toBe(false);
    expect(settled.hasTrailingParallel).toBe(false);
    expect(settled.rows.map((row) => ({ kind: row.kind, lane: row.lane, color: row.branchColor }))).toEqual([
      { kind: "reasoning", lane: 0, color: undefined },
      { kind: "inspect", lane: 0, color: undefined },
      { kind: "inspect", lane: 1, color: "brand" },
      { kind: "inspect", lane: 2, color: "teal" },
      { kind: "inspect", lane: 0, color: undefined },
    ]);
    expect(settled.branches).toEqual([
      expect.objectContaining({
        kind: "parallel",
        lane: 1,
        color: "brand",
        fromRow: 2,
        forkAtRow: 1,
        toRow: 3,
        joinAfterRow: 3,
        outcome: "merged",
      }),
      expect.objectContaining({
        kind: "parallel",
        lane: 2,
        color: "teal",
        fromRow: 3,
        forkAtRow: 1,
        toRow: 3,
        joinAfterRow: 3,
        outcome: "merged",
      }),
    ]);

    // Live batch: running strand stays open (toRow: null), error strand turns red, leading/trailing flags set
    const live = build(
      [
        traceMessage("t-live", [
          { call_id: "p1", batch_id: "b2", name: "read_file", arguments: { path: "a.ts" }, phase: "end" },
          { call_id: "p2", batch_id: "b2", name: "grep", arguments: { pattern: "x" }, phase: "start" },
          { call_id: "p3", batch_id: "b2", name: "list_dir", arguments: { path: "missing" }, phase: "error", error: "nope" },
        ]),
      ],
      { active: true },
    );

    expect(live.hasLeadingParallel).toBe(true);
    expect(live.hasTrailingParallel).toBe(true);
    expect(live.branches).toEqual([
      expect.objectContaining({
        kind: "parallel",
        lane: 1,
        fromRow: 1,
        forkAtRow: 0,
        toRow: null,
        joinAfterRow: 2,
        outcome: "open",
      }),
      expect.objectContaining({
        kind: "parallel",
        lane: 2,
        color: "error",
        fromRow: 2,
        forkAtRow: 0,
        toRow: 2,
        joinAfterRow: 2,
        outcome: "error",
      }),
    ]);

    // Large parallel batch caps side strands at 3 parallel lanes (maxLane === 3)
    const fiveWay = build([
      traceMessage("t-five", [
        { call_id: "f1", batch_id: "b3", name: "read_file", arguments: { path: "a.ts" }, phase: "end" },
        { call_id: "f2", batch_id: "b3", name: "grep", arguments: { pattern: "one" }, phase: "end" },
        { call_id: "f3", batch_id: "b3", name: "list_dir", arguments: { path: "src" }, phase: "end" },
        { call_id: "f4", batch_id: "b3", name: "find_files", arguments: { glob: "*.ts" }, phase: "end" },
        { call_id: "f5", batch_id: "b3", name: "web_search", arguments: { query: "nanobot" }, phase: "end" },
      ]),
    ]);
    expect(fiveWay.maxLane).toBe(3);
    expect(fiveWay.rows.map((r) => r.lane)).toEqual([0, 1, 2, 3, 3]);

    // Subsequent batch reuses freed Lane 1 without unbounded lane growth
    const twoBatches = build([
      traceMessage("t-two", [
        { call_id: "a1", batch_id: "b-first", name: "read_file", arguments: { path: "a.ts" }, phase: "end" },
        { call_id: "a2", batch_id: "b-first", name: "grep", arguments: { pattern: "one" }, phase: "end" },
        { call_id: "mid", name: "list_dir", arguments: { path: "." }, phase: "end" },
        { call_id: "b1", batch_id: "b-second", name: "read_file", arguments: { path: "b.ts" }, phase: "end" },
        { call_id: "b2", batch_id: "b-second", name: "grep", arguments: { pattern: "two" }, phase: "end" },
      ]),
    ]);
    expect(twoBatches.maxLane).toBe(1);
    expect(twoBatches.rows.map((r) => r.lane)).toEqual([0, 1, 0, 0, 1]);
  });

  it("handles async exec -> exec_session side branch fork, merge, squashing, and error exit coloring", () => {
    const sid = "012345abcdef";
    const initialWait = `Process running. session_id: ${sid}\nRuntime remaining: 120.0s\nElapsed: 1.0s\nInitial wait ended; session remains active.`;
    const stillRunning = `Process running. session_id: ${sid}\nRuntime remaining: 110.0s\nElapsed: 2.0s`;

    // Immediately adjacent exec -> single exec_session squashes onto Lane 0 without branch noise
    const squashed = build([
      traceMessage("t-squash", [
        { call_id: "e1", name: "exec", arguments: { command: "bun test" }, phase: "end", result: initialWait },
        { call_id: "s1", name: "exec_session", arguments: { session_id: sid }, phase: "end", result: "Exit code: 0\nElapsed: 2.0s" },
      ]),
    ]);
    expect(squashed.hasBranches).toBe(false);
    expect(squashed.maxLane).toBe(0);
    expect(squashed.rows).toHaveLength(1);
    expect(squashed.rows[0]).toMatchObject({
      kind: "command",
      lane: 0,
      status: "done",
      payload: { type: "exec-session", commandOverride: "bun test" },
    });

    // Overlapping exec -> intervening work -> intermediate running check (elided) -> terminal merge
    // Also verify stdout mentioning "Exit code: 1" before a real "Exit code: 0" footer stays green.
    const merged = build([
      traceMessage("t-async-ok", [
        { call_id: "e1", name: "exec", arguments: { command: "bun test" }, phase: "end", result: initialWait },
        { call_id: "r1", name: "read_file", arguments: { path: "README.md" }, phase: "end" },
        { call_id: "p1", name: "exec_session", arguments: { session_id: sid }, phase: "end", result: stillRunning },
        { call_id: "p2", name: "exec_session", arguments: { session_id: sid }, phase: "end", result: "Previous run had Exit code: 1\nExit code: 0\nElapsed: 4.0s" },
      ]),
    ]);

    expect(merged.hasBranches).toBe(true);
    expect(merged.maxLane).toBe(1);
    expect(merged.rows.map((r) => ({ kind: r.kind, lane: r.lane, status: r.status }))).toEqual([
      { kind: "command", lane: 1, status: "done" },
      { kind: "inspect", lane: 0, status: "done" },
      { kind: "command-merge", lane: 0, status: "done" },
    ]);
    expect(merged.rows[0]?.branchColor).toBe("brand");
    expect(merged.rows[2]).toMatchObject({
      mergeColor: "brand",
      payload: { type: "exec-session", commandOverride: "bun test" },
    });
    expect(merged.branches).toEqual([
      expect.objectContaining({
        kind: "async",
        lane: 1,
        color: "brand",
        fromRow: 0,
        toRow: 2,
        outcome: "merged",
      }),
    ]);

    // Non-zero exit code colors both originating fork row, branch edge, and merge commit as error
    const errored = build([
      traceMessage("t-async-err", [
        { call_id: "e1", name: "exec", arguments: { command: "bun test" }, phase: "end", result: initialWait },
        { call_id: "r1", name: "read_file", arguments: { path: "README.md" }, phase: "end" },
        { call_id: "p2", name: "exec_session", arguments: { session_id: sid }, phase: "end", result: "Exit code: 1\nElapsed: 4.0s" },
      ]),
    ]);

    expect(errored.rows[0]?.branchColor).toBe("error");
    expect(errored.rows[2]).toMatchObject({
      kind: "command-merge",
      lane: 0,
      status: "error",
      mergeColor: "error",
    });
    expect(errored.branches).toEqual([
      expect.objectContaining({
        kind: "async",
        lane: 1,
        color: "error",
        fromRow: 0,
        toRow: 2,
        outcome: "error",
      }),
    ]);

    // Unfinished async exec when turn is stopped caps branch with stopped color
    const stopped = build(
      [
        traceMessage("t-async-stop", [
          { call_id: "e1", name: "exec", arguments: { command: "bun test" }, phase: "end", result: initialWait },
        ]),
      ],
      { active: false, outcome: "stopped" },
    );
    expect(stopped.rows[0]?.branchColor).toBe("stopped");
    expect(stopped.branches).toEqual([
      expect.objectContaining({
        kind: "async",
        lane: 1,
        color: "stopped",
        fromRow: 0,
        toRow: null,
        outcome: "stopped",
      }),
    ]);
  });

  it("models bidirectional subagent lifecycle: create fork -> send sync -> check merge and cancel stopped cap", () => {
    const lifecycle = build([
      traceMessage("t-sub", [
        { call_id: "s-create", name: "subagent", arguments: { action: "create", label: "research" }, phase: "end" },
        { call_id: "r1", name: "read_file", arguments: { path: "notes.md" }, phase: "end" },
        { call_id: "s-send", name: "subagent", arguments: { action: "send", label: "research", message: "focus on auth" }, phase: "end" },
        { call_id: "s-check", name: "subagent", arguments: { action: "check", label: "research" }, phase: "end" },
      ]),
    ]);

    expect(lifecycle.hasBranches).toBe(true);
    expect(lifecycle.maxLane).toBe(1);
    expect(lifecycle.stats.subagents).toBe(1);
    expect(lifecycle.rows.map((r) => ({ kind: r.kind, lane: r.lane, label: r.subagentLabel }))).toEqual([
      { kind: "subagent-fork", lane: 1, label: "research" },
      { kind: "inspect", lane: 0, label: undefined },
      { kind: "subagent-send", lane: 1, label: "research" },
      { kind: "subagent-merge", lane: 0, label: "research" },
    ]);
    expect(lifecycle.rows[2]).toMatchObject({
      kind: "subagent-send",
      lane: 1,
      branchColor: "brand",
      mergeColor: "brand",
      subagentLabel: "research",
    });
    expect(lifecycle.rows[3]).toMatchObject({
      kind: "subagent-merge",
      lane: 0,
      mergeColor: "brand",
      subagentLabel: "research",
    });
    expect(lifecycle.branches).toEqual([
      expect.objectContaining({
        kind: "sync-to-branch",
        lane: 1,
        color: "brand",
        fromRow: 2,
        toRow: 2,
        outcome: "merged",
      }),
      expect.objectContaining({
        kind: "async",
        lane: 1,
        color: "brand",
        fromRow: 0,
        toRow: 3,
        outcome: "merged",
      }),
    ]);

    // Failed subagent check paints fork, merge, and edge in error color
    const failedMerge = build([
      traceMessage("t-sub-err", [
        { call_id: "s-create", name: "subagent", arguments: { action: "create", label: "audit" }, phase: "end" },
        { call_id: "s-check", name: "subagent", arguments: { action: "check", label: "audit" }, phase: "error", error: "timed out" },
      ]),
    ]);
    expect(failedMerge.rows[0]?.branchColor).toBe("error");
    expect(failedMerge.rows[1]).toMatchObject({
      kind: "subagent-merge",
      lane: 0,
      status: "error",
      mergeColor: "error",
    });
    expect(failedMerge.branches[0]).toMatchObject({
      kind: "async",
      color: "error",
      outcome: "error",
      fromRow: 0,
      toRow: 1,
    });

    // Subagent cancel terminates the side branch with a stopped cap and frees its lane
    const cancelled = build([
      traceMessage("t-sub-cancel", [
        { call_id: "s-create", name: "subagent", arguments: { action: "create", label: "scraper" }, phase: "end" },
        { call_id: "r1", name: "read_file", arguments: { path: "index.ts" }, phase: "end" },
        { call_id: "s-cancel", name: "subagent", arguments: { action: "cancel", label: "scraper" }, phase: "end" },
        { call_id: "s-next", name: "subagent", arguments: { action: "create", label: "fallback" }, phase: "end" },
      ]),
    ]);

    expect(cancelled.maxLane).toBe(1);
    expect(cancelled.stats.subagents).toBe(2);
    expect(cancelled.rows[2]).toMatchObject({
      lane: 1,
      branchColor: "stopped",
      status: "stopped",
      subagentLabel: "scraper",
    });
    expect(cancelled.rows[3]).toMatchObject({
      kind: "subagent-fork",
      lane: 1,
      subagentLabel: "fallback",
    });
    expect(cancelled.branches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "async",
          lane: 1,
          color: "stopped",
          fromRow: 0,
          toRow: null,
          outcome: "stopped",
        }),
      ]),
    );

    // Distinct subagents & unnamed trace-only lifecycle count accurately without double-counting
    const twoTasks = build([
      traceMessage("t-two", [
        { call_id: "c1", name: "subagent", arguments: { action: "create", label: "research" }, phase: "end" },
        { call_id: "c2", name: "subagent", arguments: { action: "create", label: "tests" }, phase: "end" },
        { call_id: "s1", name: "subagent", arguments: { action: "send", label: "research" }, phase: "end" },
        { call_id: "k1", name: "subagent", arguments: { action: "check", label: "research" }, phase: "end" },
        { call_id: "k2", name: "subagent", arguments: { action: "check", label: "tests" }, phase: "end" },
      ]),
    ]);
    expect(twoTasks.stats.subagents).toBe(2);

    const unnamedLifecycle = build([
      traceMessage("t-unnamed", [], ['subagent("create")', 'subagent("send")', 'subagent("check")']),
    ]);
    expect(unnamedLifecycle.stats.subagents).toBe(1);
  });

  it("merges wait=true subagent branches back into Lane 0 (single and parallel batches) and closes background subagents on read_session", () => {
    // 1. Parallel wait=true subagent batch fans out onto lanes 1..3 and merges all strands back into Lane 0.
    const parallelWaitSettled = build([
      traceMessage("t-wait-batch", [
        { call_id: "w1", batch_id: "i0:b0", name: "subagent", arguments: { action: "create", label: "Beijing weather", wait: true }, phase: "end", result: "Sunny -3.4C" },
        { call_id: "w2", batch_id: "i0:b0", name: "subagent", arguments: { action: "create", label: "Nanjing weather", wait: true }, phase: "end", result: "Rain 5.3C" },
        { call_id: "w3", batch_id: "i0:b0", name: "subagent", arguments: { action: "create", label: "Xian weather", wait: true }, phase: "end", result: "Cloudy 3.4C" },
      ]),
    ]);

    expect(parallelWaitSettled.hasBranches).toBe(true);
    expect(parallelWaitSettled.maxLane).toBe(3);
    expect(parallelWaitSettled.hasLeadingParallel).toBe(true);
    expect(parallelWaitSettled.hasTrailingParallel).toBe(true);
    expect(parallelWaitSettled.stats.subagents).toBe(3);
    expect(parallelWaitSettled.rows.map((r) => ({ kind: r.kind, lane: r.lane, label: r.subagentLabel }))).toEqual([
      { kind: "subagent-fork", lane: 1, label: "Beijing weather" },
      { kind: "subagent-fork", lane: 2, label: "Nanjing weather" },
      { kind: "subagent-fork", lane: 3, label: "Xian weather" },
    ]);
    expect(parallelWaitSettled.branches).toEqual([
      expect.objectContaining({ kind: "parallel", lane: 1, fromRow: 0, forkAtRow: 0, toRow: 2, joinAfterRow: 2, outcome: "merged" }),
      expect.objectContaining({ kind: "parallel", lane: 2, fromRow: 1, forkAtRow: 1, toRow: 2, joinAfterRow: 2, outcome: "merged" }),
      expect.objectContaining({ kind: "parallel", lane: 3, fromRow: 2, forkAtRow: 2, toRow: 2, joinAfterRow: 2, outcome: "merged" }),
    ]);

    // 2. While running, unfinished wait=true strands stay open; finished strands merge back individually.
    const parallelWaitLive = build([
      traceMessage("t-wait-live", [
        { call_id: "w1", batch_id: "i0:b1", name: "subagent", arguments: { action: "create", label: "Beijing weather", wait: true }, phase: "end", result: "Sunny" },
        { call_id: "w2", batch_id: "i0:b1", name: "subagent", arguments: { action: "create", label: "Nanjing weather", wait: true }, phase: "start" },
      ]),
    ], { active: true });
    expect(parallelWaitLive.branches).toEqual([
      expect.objectContaining({ kind: "parallel", lane: 1, fromRow: 0, forkAtRow: 0, toRow: 1, joinAfterRow: 1, outcome: "merged" }),
      expect.objectContaining({ kind: "parallel", lane: 2, fromRow: 1, forkAtRow: 1, toRow: null, joinAfterRow: 1, outcome: "open" }),
    ]);

    // 3. Single wait=true subagent merges back immediately and frees Lane 1 for subsequent steps.
    const singleWaitThenNext = build([
      traceMessage("t-wait-single", [
        { call_id: "w1", name: "subagent", arguments: { action: "create", label: "Check A", wait: true }, phase: "end", result: "OK A" },
        { call_id: "w2", name: "subagent", arguments: { action: "create", label: "Check B", wait: true }, phase: "end", result: "OK B" },
      ]),
    ]);
    expect(singleWaitThenNext.maxLane).toBe(1);
    expect(singleWaitThenNext.branches).toEqual([
      expect.objectContaining({ kind: "parallel", lane: 1, fromRow: 0, forkAtRow: 0, toRow: 0, joinAfterRow: 0, outcome: "merged" }),
      expect.objectContaining({ kind: "parallel", lane: 1, fromRow: 1, forkAtRow: 1, toRow: 1, joinAfterRow: 1, outcome: "merged" }),
    ]);

    // 4. Background subagent (wait=false) merges cleanly when read via read_session(session_key="subagent:<task_id>").
    const bgReadMerge = build([
      traceMessage("t-bg-read", [
        {
          call_id: "bg1",
          name: "subagent",
          arguments: { action: "create", label: "Audit auth" },
          phase: "end",
          result: "Subagent [Audit auth] started (id: task-auth-1, session_key: subagent:task-auth-1). I'll notify you when it completes.",
        },
        { call_id: "r1", name: "read_file", arguments: { path: "README.md" }, phase: "end" },
        { call_id: "rs1", name: "read_session", arguments: { session_key: "subagent:task-auth-1" }, phase: "end" },
      ]),
    ]);
    expect(bgReadMerge.rows.map((r) => ({ kind: r.kind, lane: r.lane, label: r.subagentLabel, taskId: r.subagentTaskId }))).toEqual([
      { kind: "subagent-fork", lane: 1, label: "Audit auth", taskId: "task-auth-1" },
      { kind: "inspect", lane: 0, label: undefined, taskId: undefined },
      { kind: "subagent-merge", lane: 0, label: "Audit auth", taskId: "task-auth-1" },
    ]);
    expect(bgReadMerge.branches).toEqual([
      expect.objectContaining({ kind: "async", lane: 1, fromRow: 0, toRow: 2, outcome: "merged" }),
    ]);

    // 5. Cross-turn read_session("subagent:<task_id>") renders an incoming inherited merge into Lane 0.
    const inheritedRead = build([
      traceMessage("t-bg-inherited", [
        { call_id: "rs2", name: "read_session", arguments: { session_key: "subagent:task-prior-9" }, phase: "end" },
      ]),
    ]);
    expect(inheritedRead.rows[0]).toMatchObject({ kind: "subagent-merge", lane: 0, subagentLabel: "task-prior-9", subagentTaskId: "task-prior-9" });
    expect(inheritedRead.branches[0]).toMatchObject({ kind: "async", lane: 1, fromRow: -1, toRow: 0, outcome: "merged" });

    // 6. WebUI-owned background subagents use websocket:<task_id>; reading that session_key merges the matching branch
    // while reading an unrelated websocket chat stays a plain inspect node on Lane 0.
    const wsReadMerge = build([
      traceMessage("t-bg-ws-read", [
        {
          call_id: "bg2",
          name: "subagent",
          arguments: { action: "create", label: "Check weather" },
          phase: "end",
          result: "Subagent [Check weather] started (id: task-ws-1, session_key: websocket:task-ws-1). I'll notify you when it completes.",
        },
        { call_id: "rs-other", name: "read_session", arguments: { session_key: "websocket:unrelated-chat" }, phase: "end" },
        { call_id: "rs-child", name: "read_session", arguments: { session_key: "websocket:task-ws-1" }, phase: "end" },
      ]),
    ]);
    expect(wsReadMerge.rows.map((r) => ({ kind: r.kind, lane: r.lane, label: r.subagentLabel }))).toEqual([
      { kind: "subagent-fork", lane: 1, label: "Check weather" },
      { kind: "inspect", lane: 0, label: undefined },
      { kind: "subagent-merge", lane: 0, label: "Check weather" },
    ]);
    expect(wsReadMerge.branches).toEqual([
      expect.objectContaining({ kind: "async", lane: 1, fromRow: 0, toRow: 2, outcome: "merged" }),
    ]);

    // 7. Cross-turn WebUI read_session("websocket:<task_id>") merges via knownSubagentTaskIds OR task_state in result,
    // and never mis-closes a different active subagent in the current turn.
    const wsCrossTurnKnown = build(
      [
        traceMessage("t-ws-cross-known", [
          {
            call_id: "bg-new",
            name: "subagent",
            arguments: { action: "create", label: "New task" },
            phase: "end",
            result: "Subagent [New task] started (id: task-ws-2, session_key: websocket:task-ws-2).",
          },
          { call_id: "rs-old", name: "read_session", arguments: { session_key: "websocket:task-ws-1" }, phase: "start" },
          { call_id: "rs-normal", name: "read_session", arguments: { session_key: "websocket:plain-chat" }, phase: "end" },
        ]),
      ],
      { active: true, knownSubagentTaskIds: new Set(["task-ws-1", "task-ws-2"]) },
    );
    expect(wsCrossTurnKnown.rows.map((r) => ({ kind: r.kind, lane: r.lane, label: r.subagentLabel }))).toEqual([
      { kind: "subagent-fork", lane: 1, label: "New task" },
      { kind: "subagent-merge", lane: 0, label: "task-ws-1" },
      { kind: "inspect", lane: 0, label: undefined },
    ]);
    expect(wsCrossTurnKnown.branches).toEqual([
      expect.objectContaining({ kind: "async", lane: 2, fromRow: -1, toRow: 1, outcome: "merged" }),
      expect.objectContaining({ kind: "async", lane: 1, fromRow: 0, toRow: null, outcome: "open" }),
    ]);

    const wsCrossTurnByResult = build([
      traceMessage("t-ws-cross-result", [
        {
          call_id: "rs-old-res",
          name: "read_session",
          arguments: { session_key: "websocket:task-ws-9" },
          phase: "end",
          result: JSON.stringify({ session_key: "websocket:task-ws-9", task_state: "done", messages: [] }),
        },
      ]),
    ]);
    expect(wsCrossTurnByResult.rows[0]).toMatchObject({ kind: "subagent-merge", lane: 0, subagentLabel: "task-ws-9" });
    expect(wsCrossTurnByResult.branches[0]).toMatchObject({ kind: "async", lane: 1, fromRow: -1, toRow: 0, outcome: "merged" });

    // 8. Cancelling a background subagent by task_id caps its branch as stopped.
    const cancelledById = build([
      traceMessage("t-bg-cancel", [
        {
          call_id: "bg-c",
          name: "subagent",
          arguments: { action: "create", label: "Slow scan" },
          phase: "end",
          result: "Subagent [Slow scan] started (id: task-cancel-1, session_key: websocket:task-cancel-1).",
        },
        { call_id: "cancel-c", name: "subagent", arguments: { action: "cancel", task_id: "task-cancel-1" }, phase: "end" },
      ]),
    ]);
    expect(cancelledById.branches).toEqual([
      expect.objectContaining({ kind: "async", lane: 1, color: "stopped", fromRow: 0, toRow: null, outcome: "stopped" }),
    ]);

    // 9. Polling read_session while task_state is still running does NOT prematurely close the branch or spawn
    // overlapping fromRow:-1 phantom dashed lines; intermediate running polls are elided once a terminal read arrives.
    const polledThree = build([
      traceMessage("t-poll-3", [
        { call_id: "s1", batch_id: "b0", name: "subagent", arguments: { action: "create", label: "Beijing" }, phase: "end", result: "Subagent [Beijing] started (id: bj, session_key: websocket:bj)." },
        { call_id: "s2", batch_id: "b0", name: "subagent", arguments: { action: "create", label: "Nanjing" }, phase: "end", result: "Subagent [Nanjing] started (id: nj, session_key: websocket:nj)." },
        { call_id: "s3", batch_id: "b0", name: "subagent", arguments: { action: "create", label: "Tokyo" }, phase: "end", result: "Subagent [Tokyo] started (id: tyo, session_key: websocket:tyo)." },
        // Poll 1: all running
        { call_id: "p1a", batch_id: "b1", name: "read_session", arguments: { session_key: "websocket:bj" }, phase: "end", result: JSON.stringify({ task_state: "running" }) },
        { call_id: "p1b", batch_id: "b1", name: "read_session", arguments: { session_key: "websocket:nj" }, phase: "end", result: JSON.stringify({ task_state: "running" }) },
        { call_id: "p1c", batch_id: "b1", name: "read_session", arguments: { session_key: "websocket:tyo" }, phase: "end", result: JSON.stringify({ task_state: "running" }) },
        // Poll 2: bj & nj done, tyo still running
        { call_id: "p2a", batch_id: "b2", name: "read_session", arguments: { session_key: "websocket:bj" }, phase: "end", result: JSON.stringify({ task_state: "done" }) },
        { call_id: "p2b", batch_id: "b2", name: "read_session", arguments: { session_key: "websocket:nj" }, phase: "end", result: JSON.stringify({ task_state: "done" }) },
        { call_id: "p2c", batch_id: "b2", name: "read_session", arguments: { session_key: "websocket:tyo" }, phase: "end", result: JSON.stringify({ task_state: "running" }) },
        // Poll 3: tyo done + re-reading already-merged bj
        { call_id: "p3c", name: "read_session", arguments: { session_key: "websocket:tyo" }, phase: "end", result: JSON.stringify({ task_state: "done" }) },
        { call_id: "p3a", name: "read_session", arguments: { session_key: "websocket:bj" }, phase: "end", result: JSON.stringify({ task_state: "done" }) },
      ]),
    ], { knownSubagentTaskIds: new Set(["bj", "nj", "tyo"]) });
    expect(polledThree.rows.map((r) => ({ kind: r.kind, lane: r.lane, label: r.subagentLabel }))).toEqual([
      { kind: "subagent-fork", lane: 1, label: "Beijing" },
      { kind: "subagent-fork", lane: 2, label: "Nanjing" },
      { kind: "subagent-fork", lane: 3, label: "Tokyo" },
      { kind: "subagent-merge", lane: 0, label: "Beijing" },
      { kind: "subagent-merge", lane: 0, label: "Nanjing" },
      { kind: "subagent-merge", lane: 0, label: "Tokyo" },
      { kind: "subagent-wait", lane: 0, label: "bj" },
    ]);
    expect(polledThree.branches).toEqual([
      expect.objectContaining({ kind: "async", lane: 1, fromRow: 0, toRow: 3, outcome: "merged" }),
      expect.objectContaining({ kind: "async", lane: 2, fromRow: 1, toRow: 4, outcome: "merged" }),
      expect.objectContaining({ kind: "async", lane: 3, fromRow: 2, toRow: 5, outcome: "merged" }),
    ]);

    // 10. Multiple genuine cross-turn inherited merges allocate distinct lanes (1, 2, 3) instead of stacking on Lane 1.
    const multiInherited = build([
      traceMessage("t-multi-inherited", [
        { call_id: "i1", name: "read_session", arguments: { session_key: "websocket:old-1" }, phase: "end", result: JSON.stringify({ task_state: "done" }) },
        { call_id: "i2", name: "read_session", arguments: { session_key: "websocket:old-2" }, phase: "end", result: JSON.stringify({ task_state: "done" }) },
        { call_id: "i3", name: "read_session", arguments: { session_key: "websocket:old-3" }, phase: "end", result: JSON.stringify({ task_state: "done" }) },
      ]),
    ]);
    expect(multiInherited.branches.map((b) => ({ lane: b.lane, fromRow: b.fromRow, toRow: b.toRow }))).toEqual([
      { lane: 1, fromRow: -1, toRow: 0 },
      { lane: 2, fromRow: -1, toRow: 1 },
      { lane: 3, fromRow: -1, toRow: 2 },
    ]);

    // 11. Label-less subagent(action="create", task=...) derives a compact fallback preview and merges by task_id.
    const labellessMerge = build([
      traceMessage("t-no-label", [
        {
          call_id: "nl1",
          name: "subagent",
          arguments: { action: "create", task: "Check Beijing weather", preset: "fast" },
          phase: "end",
          result: "Subagent started (id: task-nl-1, session_key: websocket:task-nl-1).",
        },
        {
          call_id: "nl2",
          name: "read_session",
          arguments: { session_key: "websocket:task-nl-1" },
          phase: "end",
          result: JSON.stringify({ task_state: "done" }),
        },
      ]),
    ]);
    expect(labellessMerge.rows.map((r) => ({ kind: r.kind, lane: r.lane, label: r.subagentLabel, taskId: r.subagentTaskId }))).toEqual([
      { kind: "subagent-fork", lane: 1, label: "Check Beijing weather", taskId: "task-nl-1" },
      { kind: "subagent-merge", lane: 0, label: "Check Beijing weather", taskId: "task-nl-1" },
    ]);
  });

  it("derives accurate live headers without double-counting an inherited single-lane async session as parallel", () => {
    const mcpPresets = new Map([
      ["browserbase", { display_name: "Browserbase", icons: [] }],
    ]);
    const cliApps = new Map([["blender", BLENDER_CLI]]);
    const liveHeader = (messages: UIMessage[]) => {
      const graph = build(messages, { active: true, cliApps });
      return {
        graph,
        header: describeLiveTrajectoryActivity(graph, mcpPresets, i18n.t),
      };
    };

    expect(liveHeader([]).header).toBe("Thinking");
    expect(liveHeader([reasoningMessage("r1", "Checking options", true)]).header).toBe("Thinking");

    // Inherited single-lane async exec_session (fromRow: -1 on lane 1) must NOT be double-counted as parallel
    const inherited = liveHeader([
      traceMessage("orphan-session", [
        { call_id: "poll-1", name: "exec_session", arguments: { session_id: "012345abcdef" }, phase: "start" },
      ]),
    ]);
    expect(inherited.graph.rows).toHaveLength(1);
    expect(inherited.graph.rows[0]).toMatchObject({ kind: "command-wait", lane: 1, status: "running" });
    expect(inherited.graph.branches).toEqual([
      expect.objectContaining({ kind: "async", lane: 1, fromRow: -1, toRow: null, outcome: "open" }),
    ]);
    expect(inherited.header).toBe("Running command");

    // Single open async exec branch alone vs + concurrent lane 0 tool
    const sid = "abcdef012345";
    const openAsyncExec = `Process running. session_id: ${sid}\nRuntime remaining: 60.0s\nElapsed: 1.0s\nInitial wait ended; session remains active.`;
    expect(
      liveHeader([
        traceMessage("open-exec", [
          { call_id: "e1", name: "exec", arguments: { command: "bun test" }, phase: "end", result: openAsyncExec },
        ]),
      ]).header,
    ).toBe("Running command");
    expect(
      liveHeader([
        traceMessage("async-plus-read", [
          { call_id: "e1", name: "exec", arguments: { command: "bun test" }, phase: "end", result: openAsyncExec },
          { call_id: "r1", name: "read_file", arguments: { path: "src/app.tsx" }, phase: "start" },
        ]),
      ]).header,
    ).toBe("Running in parallel");
    expect(
      liveHeader([
        traceMessage("live-batch", [
          { call_id: "b1", batch_id: "batch-live", name: "read_file", arguments: { path: "a.ts" }, phase: "end" },
          { call_id: "b2", batch_id: "batch-live", name: "grep", arguments: { pattern: "foo" }, phase: "start" },
        ]),
      ]).header,
    ).toBe("Running in parallel");

    // Catalog display names & fallbacks + built-in inspect tools
    for (const [event, expectedHeader, expectedKind] of [
      [{ call_id: "m1", name: "mcp_browserbase_browser_navigate", arguments: { url: "https://example.com" }, phase: "start" }, "Calling Browserbase", "tool"],
      [{ call_id: "m2", name: "mcp_linear_list_issues", arguments: {}, phase: "start" }, "Calling Linear", "tool"],
      [{ call_id: "c1", name: "run_cli_app", arguments: { name: "blender", args: ["render"] }, phase: "start" }, "Running Blender", "tool"],
      [{ call_id: "c2", name: "run_cli_app", arguments: { name: "ruff", args: ["check"] }, phase: "start" }, "Running Ruff", "tool"],
      [{ call_id: "rs1", name: "read_session", arguments: { session_key: "@mira" }, phase: "start" }, "Reading", "inspect"],
      [{ call_id: "ss1", name: "search_sessions", arguments: { query: "release" }, phase: "start" }, "Searching", "inspect"],
      [{ call_id: "ts1", name: "tool_search", arguments: { query: "linear" }, phase: "start" }, "Searching", "inspect"],
    ] as Array<[ToolProgressEvent, string, string]>) {
      const res = liveHeader([traceMessage(event.call_id!, [event])]);
      expect(res.graph.rows[0]?.kind).toBe(expectedKind);
      expect(res.header).toBe(expectedHeader);
    }

    expect(
      build([traceMessage("lt", [{ call_id: "lt1", name: "local_trigger", arguments: { action: "list" }, phase: "end" }])]).rows[0]?.kind,
    ).toBe("inspect");

    // call_tool wrapping an mcp_* tool unwraps into a first-class catalog-mcp row and live MCP header
    for (const [innerName, innerArgs, expectedHeader] of [
      ["mcp_browserbase_browser_navigate", { url: "https://example.com" }, "Calling Browserbase"],
      ["mcp_linear_list_issues", {}, "Calling Linear"],
    ] as const) {
      const wrapped = liveHeader([
        traceMessage(`call-${innerName}`, [{
          call_id: `cm-${innerName}`,
          name: "call_tool",
          arguments: { name: innerName, arguments: innerArgs },
          phase: "start",
        }]),
      ]);
      expect(wrapped.graph.rows[0]).toMatchObject({
        kind: "tool",
        payload: { type: "catalog-mcp", toolName: innerName, args: innerArgs },
      });
      expect(wrapped.header).toBe(expectedHeader);
    }
  });
});
