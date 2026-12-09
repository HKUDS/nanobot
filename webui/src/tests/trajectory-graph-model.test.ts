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
    outcome?: "stopped" | "interrupted";
    edits?: Map<string, FileEditSummary[]>;
    cliApps?: Map<string, CliAppInfo>;
  } = {},
) {
  return buildTrajectoryGraph(
    messages,
    options.edits ?? EMPTY_EDITS,
    options.active ?? false,
    options.outcome,
    options.cliApps ?? EMPTY_CLI,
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
      payload: { type: "exec-session", commandOverride: "bun test", mergedFromExec: true },
    });

    // Overlapping exec -> intervening work -> intermediate running check (elided) -> terminal merge
    const merged = build([
      traceMessage("t-async-ok", [
        { call_id: "e1", name: "exec", arguments: { command: "bun test" }, phase: "end", result: initialWait },
        { call_id: "r1", name: "read_file", arguments: { path: "README.md" }, phase: "end" },
        { call_id: "p1", name: "exec_session", arguments: { session_id: sid }, phase: "end", result: stillRunning },
        { call_id: "p2", name: "exec_session", arguments: { session_id: sid }, phase: "end", result: "Exit code: 0\nElapsed: 4.0s" },
      ]),
    ]);

    expect(merged.hasBranches).toBe(true);
    expect(merged.maxLane).toBe(1);
    expect(merged.stats.merges).toBe(1);
    expect(merged.rows.map((r) => ({ kind: r.kind, lane: r.lane, status: r.status }))).toEqual([
      { kind: "command", lane: 1, status: "done" },
      { kind: "inspect", lane: 0, status: "done" },
      { kind: "command-merge", lane: 0, status: "done" },
    ]);
    expect(merged.rows[0]?.branchColor).toBe("brand");
    expect(merged.rows[2]).toMatchObject({
      mergeFromLane: 1,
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
      mergeFromLane: 1,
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
    expect(lifecycle.stats.merges).toBe(1);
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
      mergeFromLane: 1,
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
        label: "research",
      }),
      expect.objectContaining({
        kind: "async",
        lane: 1,
        color: "brand",
        fromRow: 0,
        toRow: 3,
        outcome: "merged",
        label: "research",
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
      mergeFromLane: 1,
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
          label: "scraper",
        }),
      ]),
    );
  });

  it("derives accurate live headers without double-counting an inherited single-lane async session as parallel", () => {
    const mcpPresets = new Map([
      ["browserbase", { display_name: "Browserbase", icons: [] }],
    ]);
    const cliApps = new Map([["blender", BLENDER_CLI]]);
    const liveHeader = (
      messages: UIMessage[],
      extra: { edits?: Map<string, FileEditSummary[]> } = {},
    ) => {
      const graph = build(messages, {
        active: true,
        cliApps,
        edits: extra.edits,
      });
      return {
        graph,
        header: describeLiveTrajectoryActivity(graph, mcpPresets, i18n.t),
      };
    };

    // Empty / reasoning -> Thinking
    expect(liveHeader([]).header).toBe("Thinking");
    expect(liveHeader([reasoningMessage("r1", "Checking options", true)]).header).toBe("Thinking");

    // Single running command -> Running command
    expect(
      liveHeader([
        traceMessage("c1", [{ call_id: "e1", name: "exec", arguments: { command: "bun test" }, phase: "start" }]),
      ]).header,
    ).toBe("Running command");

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

    // Single open async exec branch (no other running lane) -> Running command
    const sid = "abcdef012345";
    const openAsyncExec = `Process running. session_id: ${sid}\nRuntime remaining: 60.0s\nElapsed: 1.0s\nInitial wait ended; session remains active.`;
    expect(
      liveHeader([
        traceMessage("open-exec", [
          { call_id: "e1", name: "exec", arguments: { command: "bun test" }, phase: "end", result: openAsyncExec },
        ]),
      ]).header,
    ).toBe("Running command");

    // Open async branch on lane 1 + concurrent running tool on lane 0 -> Running in parallel
    expect(
      liveHeader([
        traceMessage("async-plus-read", [
          { call_id: "e1", name: "exec", arguments: { command: "bun test" }, phase: "end", result: openAsyncExec },
          { call_id: "r1", name: "read_file", arguments: { path: "src/app.tsx" }, phase: "start" },
        ]),
      ]).header,
    ).toBe("Running in parallel");

    // Parallel batch with open side strand -> Running in parallel
    expect(
      liveHeader([
        traceMessage("live-batch", [
          { call_id: "b1", batch_id: "batch-live", name: "read_file", arguments: { path: "a.ts" }, phase: "end" },
          { call_id: "b2", batch_id: "batch-live", name: "grep", arguments: { pattern: "foo" }, phase: "start" },
        ]),
      ]).header,
    ).toBe("Running in parallel");

    // Active subagent fork -> Running subtask
    expect(
      liveHeader([
        traceMessage("sub-live", [
          { call_id: "s1", name: "subagent", arguments: { action: "create", label: "research" }, phase: "end" },
        ]),
      ]).header,
    ).toBe("Running subtask");

    // MCP with catalog display name & fallback display name
    expect(
      liveHeader([
        traceMessage("mcp-known", [
          { call_id: "m1", name: "mcp_browserbase_browser_navigate", arguments: { url: "https://example.com" }, phase: "start" },
        ]),
      ]).header,
    ).toBe("Calling Browserbase");
    expect(
      liveHeader([
        traceMessage("mcp-fallback", [
          { call_id: "m2", name: "mcp_linear_list_issues", arguments: {}, phase: "start" },
        ]),
      ]).header,
    ).toBe("Calling Linear");

    // CLI with catalog display name & fallback display name
    expect(
      liveHeader([
        traceMessage("cli-known", [
          { call_id: "c1", name: "run_cli_app", arguments: { name: "blender", args: ["render"] }, phase: "start" },
        ]),
      ]).header,
    ).toBe("Running Blender");
    expect(
      liveHeader([
        traceMessage("cli-fallback", [
          { call_id: "c2", name: "run_cli_app", arguments: { name: "ruff", args: ["check"] }, phase: "start" },
        ]),
      ]).header,
    ).toBe("Running Ruff");

    // Read / search / web_search / web_fetch / file edit
    expect(
      liveHeader([
        traceMessage("read", [{ call_id: "r1", name: "read_file", arguments: { path: "a.ts" }, phase: "start" }]),
      ]).header,
    ).toBe("Reading");
    expect(
      liveHeader([
        traceMessage("ws", [{ call_id: "w1", name: "web_search", arguments: { query: "nanobot" }, phase: "start" }]),
      ]).header,
    ).toBe("Searching web");

    // Built-in session/tool search & read tools map to inspect rows and live reading/searching headers
    const readSessionLive = liveHeader([
      traceMessage("rs", [{ call_id: "rs1", name: "read_session", arguments: { session_key: "@mira" }, phase: "start" }]),
    ]);
    expect(readSessionLive.graph.rows[0]?.kind).toBe("inspect");
    expect(readSessionLive.header).toBe("Reading");

    const searchSessionsLive = liveHeader([
      traceMessage("ss", [{ call_id: "ss1", name: "search_sessions", arguments: { query: "release" }, phase: "start" }]),
    ]);
    expect(searchSessionsLive.graph.rows[0]?.kind).toBe("inspect");
    expect(searchSessionsLive.header).toBe("Searching");

    const toolSearchLive = liveHeader([
      traceMessage("ts", [{ call_id: "ts1", name: "tool_search", arguments: { query: "linear" }, phase: "start" }]),
    ]);
    expect(toolSearchLive.graph.rows[0]?.kind).toBe("inspect");
    expect(toolSearchLive.header).toBe("Searching");

    const listTriggers = build([
      traceMessage("lt", [{ call_id: "lt1", name: "local_trigger", arguments: { action: "list" }, phase: "end" }]),
    ]);
    expect(listTriggers.rows[0]?.kind).toBe("inspect");

    // call_tool wrapping an mcp_* tool unwraps into a first-class catalog-mcp row and live MCP header
    const wrappedMcpKnown = liveHeader([
      traceMessage("call-mcp-known", [{
        call_id: "cm1",
        name: "call_tool",
        arguments: { name: "mcp_browserbase_browser_navigate", arguments: { url: "https://example.com" } },
        phase: "start",
      }]),
    ]);
    expect(wrappedMcpKnown.graph.rows[0]).toMatchObject({
      kind: "tool",
      payload: { type: "catalog-mcp", toolName: "mcp_browserbase_browser_navigate", args: { url: "https://example.com" } },
    });
    expect(wrappedMcpKnown.header).toBe("Calling Browserbase");

    const wrappedMcpFallback = liveHeader([
      traceMessage("call-mcp-fallback", [{
        call_id: "cm2",
        name: "call_tool",
        arguments: { name: "mcp_linear_list_issues", arguments: {} },
        phase: "start",
      }]),
    ]);
    expect(wrappedMcpFallback.graph.rows[0]).toMatchObject({
      kind: "tool",
      payload: { type: "catalog-mcp", toolName: "mcp_linear_list_issues", args: {} },
    });
    expect(wrappedMcpFallback.header).toBe("Calling Linear");
  });

  it("counts unique subagent tasks in stats.subagents without double-counting create + send + check", () => {
    const singleTask = build([
      traceMessage("t-one", [
        { call_id: "c1", name: "subagent", arguments: { action: "create", label: "research" }, phase: "end" },
        { call_id: "s1", name: "subagent", arguments: { action: "send", label: "research" }, phase: "end" },
        { call_id: "s2", name: "subagent", arguments: { action: "send", label: "research" }, phase: "end" },
        { call_id: "k1", name: "subagent", arguments: { action: "check", label: "research" }, phase: "end" },
      ]),
    ]);
    expect(singleTask.stats.subagents).toBe(1);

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

    const cancelledTask = build([
      traceMessage("t-cancel", [
        { call_id: "c1", name: "subagent", arguments: { action: "create", label: "scraper" }, phase: "end" },
        { call_id: "x1", name: "subagent", arguments: { action: "cancel", label: "scraper" }, phase: "end" },
      ]),
    ]);
    expect(cancelledTask.stats.subagents).toBe(1);
  });
});
