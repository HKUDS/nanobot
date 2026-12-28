import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import type { FileEditSummary } from "@/components/thread/activity/FileEditRow";
import { buildTrajectoryGraph, describeLiveTrajectoryActivity } from "@/components/thread/activity/trajectory-graph-model";
import i18n, { setAppLanguage } from "@/i18n";
import type { CliAppInfo, ToolProgressEvent, UIMessage } from "@/lib/types";
import { coalesceActivityMessages } from "@/components/thread/activity/activity-message-model";
import type { TFunction } from "i18next";
import { describeClockActivity, formatClockDuration, formatClockLocalTime } from "@/components/thread/activity/clock-activity-model";
import { parseGenericToolTrace, describeGenericToolRun, type GenericToolStatus } from "@/components/thread/activity/generic-tool-model";
import enCommon from "@/i18n/locales/en/common.json";
import { formatToolCallTrace, canonicalToolTrace, mergeToolProgress, mergeUniqueToolTraceLines } from "@/lib/tool-traces";
import { describeExecSession, execResultStatusChip, execSessionCommands, sessionIdFromExecResult } from "@/components/thread/activity/exec-session-model";
import { redactActivityText } from "@/components/thread/activity/activity-text";
import { describeMcpActivity } from "@/components/thread/activity/mcp-activity-model";
import { describeTraceLine } from "@/components/thread/activity/trace-activity-model";
import { requestDiagram, type DiagramPalette, type DiagramRequest, type DiagramState } from "@/components/markdown-diagrams/runtime";
import type { DiagramInput, DiagramReply } from "@/components/markdown-diagrams/types";

describe("trajectory-graph-model", () => {
  describe("trajectory-graph-model", () => {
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
        options.knownSubagentTaskIds && new Map([...options.knownSubagentTaskIds].map(id => [id, { state: "running", completed_at: null }])),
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

        const inheritedRead = build([
          traceMessage("t-bg-inherited", [
            { call_id: "rs2", name: "read_session", arguments: { session_key: "subagent:task-prior-9" }, phase: "end" },
          ]),
        ]);
        expect(inheritedRead.rows[0]).toMatchObject({ kind: "subagent-merge", lane: 0, subagentLabel: "task-prior-9", subagentTaskId: "task-prior-9" });
        expect(inheritedRead.branches[0]).toMatchObject({ kind: "async", lane: 1, fromRow: -1, toRow: 0, outcome: "merged" });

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

        const polledThree = build([
          traceMessage("t-poll-3", [
            { call_id: "s1", batch_id: "b0", name: "subagent", arguments: { action: "create", label: "Beijing" }, phase: "end", result: "Subagent [Beijing] started (id: bj, session_key: websocket:bj)." },
            { call_id: "s2", batch_id: "b0", name: "subagent", arguments: { action: "create", label: "Nanjing" }, phase: "end", result: "Subagent [Nanjing] started (id: nj, session_key: websocket:nj)." },
            { call_id: "s3", batch_id: "b0", name: "subagent", arguments: { action: "create", label: "Tokyo" }, phase: "end", result: "Subagent [Tokyo] started (id: tyo, session_key: websocket:tyo)." },
            { call_id: "p1a", batch_id: "b1", name: "read_session", arguments: { session_key: "websocket:bj" }, phase: "end", result: JSON.stringify({ task_state: "running" }) },
            { call_id: "p1b", batch_id: "b1", name: "read_session", arguments: { session_key: "websocket:nj" }, phase: "end", result: JSON.stringify({ task_state: "running" }) },
            { call_id: "p1c", batch_id: "b1", name: "read_session", arguments: { session_key: "websocket:tyo" }, phase: "end", result: JSON.stringify({ task_state: "running" }) },
            { call_id: "p2a", batch_id: "b2", name: "read_session", arguments: { session_key: "websocket:bj" }, phase: "end", result: JSON.stringify({ task_state: "done" }) },
            { call_id: "p2b", batch_id: "b2", name: "read_session", arguments: { session_key: "websocket:nj" }, phase: "end", result: JSON.stringify({ task_state: "done" }) },
            { call_id: "p2c", batch_id: "b2", name: "read_session", arguments: { session_key: "websocket:tyo" }, phase: "end", result: JSON.stringify({ task_state: "running" }) },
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

      it("returns completed background branches to the trunk before the next wave without a result read", () => {
        const events = Array.from({ length: 30 }, (_, i): ToolProgressEvent => ({
          name: "subagent", arguments: { action: "create", task: `Inspect ${i}` }, phase: "end",
          call_id: `c${i}`, batch_id: `wave-${Math.floor(i / 10)}`, started_at_ms: 1000 + Math.floor(i / 10) * 2000,
          result: `Subagent started (id: task-${i}).`,
        }));
        const tasks = new Map(events.map((_, i) => [`task-${i}`, i < 20
          ? { state: "done" as const, completed_at: i < 10 ? 2 : 4 }
          : { state: "running" as const, completed_at: null }]));
        const graph = buildTrajectoryGraph([traceMessage("waves", events)], EMPTY_EDITS, true, undefined, EMPTY_CLI, tasks);
        expect(graph.maxLane).toBe(10);
        expect(graph.rows).toHaveLength(30);
        expect(graph.branches.map(({ outcome, toRow }) => [outcome, toRow])).toEqual(events.map((_, i) =>
          i < 20 ? ["merged", i < 10 ? 9 : 19] : ["open", null]));
      });

      it("settles at the last activity when a task finishes without another event, but keeps explicit merges", () => {
        const events: ToolProgressEvent[] = [
          { call_id: "create", name: "subagent", arguments: { action: "create", task: "Audit" }, phase: "end", result: "Subagent started (id: audit)." },
          { call_id: "poll", name: "read_session", arguments: { session_key: "websocket:audit" }, phase: "end", result: { task_state: "running" } },
        ];
        const tasks = new Map([["audit", { state: "done" as const, completed_at: 2 }]]);
        const graph = () => buildTrajectoryGraph([traceMessage("audit", events)], EMPTY_EDITS, true, undefined, EMPTY_CLI, tasks);
        expect(graph().branches).toEqual([expect.objectContaining({ fromRow: 0, toRow: 1, outcome: "merged" })]);
        events.push({ ...events[1], call_id: "result", started_at_ms: 3000, result: { task_state: "done" } });
        expect(graph().rows.map(row => row.kind)).toEqual(["subagent-fork", "subagent-merge"]);
        expect(graph().branches).toEqual([expect.objectContaining({ fromRow: 0, toRow: 1, outcome: "merged" })]);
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
  });

  describe("activity-message-model", () => {
    const trace = 'web_search({"query":"same query"})';

    function progressMessage(id: string, phase: "start" | "end" | "error"): UIMessage {
      return {
        id,
        role: "tool",
        kind: "trace",
        content: trace,
        traces: [trace],
        toolEvents: [{ phase, name: "web_search", arguments: { query: "same query" } }],
        createdAt: 1,
      };
    }

    describe("activity message coalescing", () => {
      it("keeps reused call IDs isolated by turn and picks the latest compatible legacy row", () => {
        const call = (id: string, turnId?: string): UIMessage => ({
          ...progressMessage(id, "start"), turnId,
          toolEvents: [{ call_id: "shared", phase: "start", name: "web_search" }],
        });
        const complete = (id: string, turnId?: string): UIMessage => ({
          ...call(id, turnId), toolEvents: [{ call_id: "shared", phase: "end", name: "web_search" }],
        });
        const result = coalesceActivityMessages([
          call("first", "a"), call("second", "b"), complete("finish-a", "a"),
        ]);
        expect(result.map((row) => [row.id, row.toolEvents?.[0].phase])).toEqual([
          ["first", "end"], ["second", "start"],
        ]);
        expect(coalesceActivityMessages([
          call("first", "a"), call("second", "b"), complete("legacy"),
        ]).map((row) => [row.id, row.toolEvents?.[0].phase])).toEqual([
          ["first", "start"], ["second", "end"],
        ]);
      });

      it("processes independent calls with a linear event-read budget", () => {
        let reads = 0;
        const messages: UIMessage[] = Array.from({ length: 1000 }, (_, index) => ({
          id: `${index}`, role: "tool", kind: "trace", content: `tool${index}()`, createdAt: index,
          get toolEvents() {
            reads++;
            return [{ call_id: `${index}`, phase: "end" as const, name: `tool${index}` }];
          },
        }));
        expect(coalesceActivityMessages(messages)).toEqual(messages);
        expect(reads).toBeLessThanOrEqual(messages.length * 4);
      });
      it("folds persisted start and terminal progress into one activity", () => {
        const result = coalesceActivityMessages([
          progressMessage("start", "start"),
          progressMessage("end", "end"),
        ]);

        expect(result).toHaveLength(1);
        expect(result[0].toolEvents?.[0]?.phase).toBe("end");
      });

      it("keeps repeated completed calls as separate activities", () => {
        const result = coalesceActivityMessages([
          progressMessage("first", "end"),
          progressMessage("second", "end"),
        ]);

        expect(result).toHaveLength(2);
      });
    });
  });

  describe("clock-activity-model", () => {
    const t = ((key: string, options?: Record<string, unknown>) => {
      let cur: unknown = enCommon;
      for (const part of key.split(".")) cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined;
      let text = typeof cur === "string" ? cur : String(options?.defaultValue ?? key);
      for (const [k, v] of Object.entries(options ?? {})) {
        if (k !== "defaultValue" && (typeof v === "string" || typeof v === "number")) text = text.replaceAll(`{{${k}}}`, String(v));
      }
      return text;
    }) as unknown as TFunction;

    describe("clock-activity-model", () => {
      it("excludes clock from generic tool grouping", () => {
        expect(parseGenericToolTrace("clock()")).toBeNull();
        expect(parseGenericToolTrace('clock({"sleep_seconds":30})')).toBeNull();
      });

      it("formats durations across seconds, minutes, hours, and locales", () => {
        expect(formatClockDuration(30, "en")).toBe("30s");
        expect(formatClockDuration(90, "en")).toBe("1m 30s");
        expect(formatClockDuration(3600, "en")).toBe("1h");
        expect(formatClockDuration(30, "zh-CN")).toBe("30秒");
      });

      it("describes read, live wait, interrupted wait, and error states", () => {
        const readMs = Date.UTC(2026, 11, 18, 9, 52, 12);
        const utc = "2026-12-18 09:52:12 UTC";

        const read = describeClockActivity({
          event: { name: "clock", phase: "end", arguments: {}, result: utc },
          status: "done", turnActive: false, nowMs: readMs, locale: "en", t,
        });
        expect(read.action).toBe("Checked time");
        expect(read.target).toBe(formatClockLocalTime(readMs, "en", new Date(readMs)));
        expect(read.icon.handAngles).toBeDefined();
        expect(read.tooltip).toContain(utc);

        const live = describeClockActivity({
          event: { name: "clock", phase: "start", arguments: { sleep_seconds: 30 }, started_at_ms: readMs - 12_000 },
          status: "running", turnActive: true, nowMs: readMs, locale: "en", t,
        });
        expect(live.action).toBe("Waiting");
        expect(live.target).toBe("30s");
        expect(live.remaining).toEqual({ seconds: 18, label: "18s left" });
        expect(live.icon.progress).toBeCloseTo(0.4, 2);

        const interrupted = describeClockActivity({
          event: { name: "clock", phase: "end", arguments: { sleep_seconds: 60 }, result: `Interrupted by pending input at ${utc}`, elapsed_ms: 8_100 },
          status: "done", turnActive: false, nowMs: readMs, locale: "en", t,
        });
        expect(interrupted.action).toBe("Wait interrupted");
        expect(interrupted.target).toBe("8s");
        expect(interrupted.icon.interrupted).toBe(true);
        expect(interrupted.tooltip).toContain("1m");

        const err = describeClockActivity({
          event: { name: "clock", phase: "error", arguments: { sleep_seconds: 9999 }, error: "sleep_seconds must be <= 3600" },
          status: "error", error: "sleep_seconds must be <= 3600", turnActive: false, nowMs: readMs, locale: "en", t,
        });
        expect(err.error).toBe(true);
        expect(err.action).toBe("Wait failed");
        expect(err.tooltip).toContain("sleep_seconds must be <= 3600");
      });

      it("classifies reads, waits, interrupted rows, and live header verbs in the trajectory graph", () => {
        const mk = (id: string, event: ToolProgressEvent): UIMessage => {
          const trace = formatToolCallTrace(event)!;
          return { id, role: "tool", kind: "trace", content: trace, traces: [trace], toolEvents: [event], createdAt: 1 };
        };

        const readGraph = buildTrajectoryGraph([mk("r", { call_id: "1", name: "clock", arguments: {}, phase: "start" })], new Map(), true, undefined, new Map());
        expect(readGraph.rows[0].kind).toBe("inspect");
        expect(describeLiveTrajectoryActivity(readGraph, new Map(), t)).toBe("Checking time");

        const waitGraph = buildTrajectoryGraph([mk("w", { call_id: "2", name: "clock", arguments: { sleep_seconds: 30 }, phase: "start" })], new Map(), true, undefined, new Map());
        expect(waitGraph.rows[0].kind).toBe("tool");
        expect(describeLiveTrajectoryActivity(waitGraph, new Map(), t)).toBe("Waiting");

        const stoppedGraph = buildTrajectoryGraph([mk("s", { call_id: "3", name: "clock", arguments: { sleep_seconds: 60 }, phase: "end", result: "Interrupted by pending input at 2026-12-18 09:52:12 UTC", elapsed_ms: 5_000 })], new Map(), false, undefined, new Map());
        expect(stoppedGraph.rows[0].status).toBe("stopped");
      });
    });
  });

  describe("exec-session-model", () => {
    const id = "012345abcdef";
    const running = `Process running. session_id: ${id}\nRuntime remaining: 123.0s\nElapsed: 3.0s`;
    const exit = (code: number) => `output\nExit code: ${code}\nElapsed: 3.0s`;
    const event = (args: Record<string, unknown>, phase: string, result?: string): ToolProgressEvent => ({
      name: "exec_session", call_id: "call-1", arguments: { session_id: id, ...args }, phase,
      ...(phase === "error" ? { error: result } : { result }),
    });
    const present = (value: ToolProgressEvent, active = true) => describeExecSession(value, active, "bun test", i18n.t);

    describe("exec session activity", () => {
      it("extracts session ids from running footers and resolves commands across sources without guessing collisions", () => {
        expect(sessionIdFromExecResult(`fake Process running. session_id: deadbeefdead\n${running}\nInitial wait ended; session remains active.`)).toBe(id);
        expect(sessionIdFromExecResult(`Process running. session_id: ${id}\n${exit(0)}`)).toBeUndefined();

        const source = (command: Record<string, string>, result: string, callId: string): UIMessage => ({
          id: callId, role: "tool", kind: "trace", content: "", createdAt: 1,
          toolEvents: [{ name: "exec", phase: "end", call_id: callId, arguments: command, result }],
        });
        const first = source({ cmd: "bun test" }, `${running}\nInitial wait ended; session remains active.`, "first");
        const otherId = "fedcba987654";
        const second = source({ command: "npm run build" }, `${running.replace(id, otherId)}\nInitial wait ended; session remains active.`, "second");
        const completed = source({ command: "wrong" }, exit(0), "completed");
        expect([...execSessionCommands([first, completed], [second])]).toEqual([[id, "bun test"], [otherId, "npm run build"]]);
        const collision = source({ command: "different command" }, `${running}\nInitial wait ended; session remains active.`, "collision");
        expect(execSessionCommands([first], [collision]).has(id)).toBe(false);
      });

      it("describes in-flight operations, inactive turns, and observed completion states without leaking private arguments", () => {
        const inFlightCases: [Record<string, unknown>, string][] = [
          [{}, "Waiting"],
          [{ wait_for: "private output" }, "Waiting"],
          [{ input: "private input" }, "Sending input"],
          [{ close_stdin: true }, "Closing stdin"],
          [{ input: "private input", close_stdin: true }, "Sending input"],
          [{ terminate: true }, "Stopping"],
        ];
        for (const [args, label] of inFlightCases) {
          const model = present(event(args, "start"));
          expect(model.label, `in-flight ${JSON.stringify(args)}`).toBe(label);
          expect(model.active).toBe(true);
          expect(JSON.stringify(model)).not.toMatch(/012345abcdef|private input|private output/);
        }

        expect(present(event({}, "start"), false)).toMatchObject({ label: "Unknown status", active: false });

        const observedStateCases: [string, string, "neutral" | "success" | "error"][] = [
          [running, "Running", "neutral"],
          [`${running}\nWait timed out after 1s; session remains active.`, "Wait timed out", "neutral"],
          [exit(0), "Done", "success"],
          [exit(7), "exit 7", "error"],
          ["Session terminated. Reason: cancelled.\nExit code: -15\nElapsed: 3.0s", "exit -15", "neutral"],
        ];
        for (const [result, label, tone] of observedStateCases) {
          expect(present(event({}, "end", result)), `observed ${label}`).toMatchObject({ label, tone, active: false });
        }

        expect(present(event({ terminate: true }, "end", exit(0))).label).toBe("Done");

        const waitNotObserved = `${exit(0)}\nWait target not observed: 'private output'`;
        const waitModel = present(event({ wait_for: "private output" }, "end", waitNotObserved));
        expect(waitModel.label).toBe("Done");
        expect(JSON.stringify(waitModel)).not.toContain("private output");
      });

      it("distinguishes timeout errors from operation errors without leaking error content", () => {
        const timeoutCases: [string, string][] = [
          ["Error: Command timed out; session was terminated. Reason: max_runtime.\nExit code: -9\nElapsed: 3.0s", "Timed out"],
          ["Error: Output silence limit reached; session was terminated. Reason: idle_timeout.\nExit code: -9\nElapsed: 3.0s", "Idle timeout"],
        ];
        for (const [result, label] of timeoutCases) {
          expect(present(event({}, "error", result)).label, `timeout ${label}`).toBe(label);
        }

        const opErrorCases: [Record<string, unknown>, string][] = [
          [{}, "Check failed"],
          [{ input: "private" }, "Input failed"],
          [{ close_stdin: true }, "Close stdin failed"],
          [{ input: "private", close_stdin: true }, "Input failed"],
          [{ terminate: true }, "Stop failed"],
        ];
        for (const [args, label] of opErrorCases) {
          const model = present(event(args, "error", `Error: exec session not found: '${id}'`));
          expect(model.label, `error ${JSON.stringify(args)}`).toBe(label);
          expect(JSON.stringify(model)).not.toContain(id);
        }
      });

      it("redacts credentials, reports input observations safely, and ignores spoofed or incomplete footers", () => {
        const redactionCases: [string, string][] = [
          ["curl -u alice:correct-horse https://example.com", "curl -u •••• https://example.com"],
          ["curl --user='alice:correct horse' https://example.com", "curl --user=•••• https://example.com"],
          ["curl --proxy-user alice:correct-horse https://example.com", "curl --proxy-user •••• https://example.com"],
          ["curl -ualice:correct-horse https://example.com", "curl -u•••• https://example.com"],
          ["curl -u\"alice:correct horse\" https://example.com", "curl -u•••• https://example.com"],
        ];
        for (const [command, expected] of redactionCases) {
          const model = describeExecSession(event({}, "end", exit(0)), true, command, i18n.t);
          expect(model.detail, `redaction ${command}`).toBe(expected);
          expect(JSON.stringify(model)).not.toContain("correct");
        }

        const inputModel = present(event({ input: "private input", close_stdin: true }, "end", exit(7)));
        expect(inputModel.label).toBe("Sent input");
        expect(inputModel.observation).toBe("exit 7");
        expect(inputModel.tone).toBe("error");
        expect(inputModel.interactionKind).toBe("sendClose");
        expect(JSON.stringify(inputModel)).not.toContain("private input");

        const fakeTermination = "Session terminated. Reason: cancelled.\nExit code: 7\nElapsed: 3.0s";
        expect(present(event({}, "end", fakeTermination))).toMatchObject({ label: "exit 7", tone: "neutral" });
        const fakeTimeout = "Error: Command timed out; session was terminated. Reason: max_runtime.\nExit code: 0\nElapsed: 3.0s";
        expect(present(event({}, "end", fakeTimeout)).label).toBe("Done");

        expect(present(event({}, "end", `Exit code: 0\nElapsed: 1.0s\n${running}`)).label)
          .toBe("Running");
        expect(present(event({}, "end", "output\nExit code: 0")).label).toBe("Unknown");
        expect(present(event({}, "end", "Process running. session_id: deadbeefdead\nRuntime remaining: 2.0s\nElapsed: 1.0s")).label)
          .toBe("Unknown");
      });

      it("detects non-zero exec exit codes as error rows and formats status chips", () => {
        const graph = buildTrajectoryGraph(
          [{
            id: "t-exec-codes",
            role: "tool",
            kind: "trace",
            content: 'exec({"command":"pytest"})',
            traces: ['exec({"command":"pytest"})', 'exec({"command":"echo ok"})'],
            toolEvents: [
              { call_id: "c1", name: "exec", arguments: { command: "pytest" }, phase: "end", result: "1 failed\nExit code: 1\nElapsed: 1.2s" },
              { call_id: "c2", name: "exec", arguments: { command: "echo ok" }, phase: "end", result: "ok\nExit code: 0\nElapsed: 0.2s" },
            ],
            createdAt: 1,
          }],
          new Map(),
          false,
          undefined,
          new Map(),
        );
        expect(graph.rows.map((r) => r.status)).toEqual(["error", "done"]);
        expect(execResultStatusChip("1 failed\nExit code: 1\nElapsed: 1.2s", true, i18n.t)).toBe("exit 1");
        expect(execResultStatusChip("ok\nExit code: 0\nElapsed: 0.2s", false, i18n.t)).toBeUndefined();
        expect(execResultStatusChip("Error: Command timed out; session was terminated. Reason: max_runtime.\nExit code: -9\nElapsed: 30.0s", true, i18n.t)).toBe("Timed out");
      });
    });
  });

  describe("generic-tool-model", () => {
    function describeRun(line: string, status: GenericToolStatus = "done") {
      const trace = parseGenericToolTrace(line);
      expect(trace, `Expected parsed trace for ${line}`).not.toBeNull();
      return describeGenericToolRun([{ trace: trace!, status }], i18n.t);
    }

    describe("generic tool activity semantics", () => {
      it("formats, bounds, and redacts rg argument previews across statuses", () => {
        for (const status of ["running", "done", "error"] as const) {
          const presentation = describeRun('rg({"args":["-n","hello world","src"]})', status);
          expect(presentation.detail, `status=${status}`).toBe('-n "hello world" src');
          expect(presentation.status, `status=${status}`).toBe(status);
        }

        const bounded = describeRun(`rg(${JSON.stringify({ args: ["sk-proj-abcdefghijklmno", "x".repeat(120)] })})`);
        expect(bounded.detail).toContain("<redacted>");
        expect(bounded.detail.length).toBeLessThanOrEqual(88);

        const escaped = describeRun(`rg(${JSON.stringify({ args: [String.raw`resolve\(`, ""] })})`);
        expect(escaped.detail).toBe('resolve\\( ""');
      });

      it("describes generic tool traces without exposing implementation syntax", () => {
        const cases = [
          ['find_files({"glob":"*.tsx"})', "Found", "*.tsx"],
          ['grep({"pattern":"dream_cursor"})', "Searched", "“dream_cursor”"],
          ['list_dir({"path":"memory"})', "Listed", "memory"],
          ['read_file({"path":"docs/guide.md"})', "Read", "docs/guide.md"],
          ['memory_search({"query":"launch date"})', "Searched memory", "“launch date”"],
          ['generate_image({"prompt":"private launch art"})', "Generated image", ""],
          ['spawn({"label":"Research competitors","task":"private task"})', "Subtask", "Research competitors"],
          ['subagent("create")', "Subtask", ""],
          ['subagent({"action":"create","label":"Research competitors","task":"private task"})', "Subtask", "Research competitors"],
          ['subagent({"action":"create","task":"Check Beijing weather"})', "Subtask", "Check Beijing weather"],
          ['subagent("check")', "Subtask done", ""],
          ['subagent("send")', "Synced to subtask", ""],
          ['subagent("cancel")', "Stopped subtask", ""],
          ['message({"channel":"telegram","content":"private message"})', "Sent message", "telegram"],
          ['learn_about_runtime({})', "Inspected runtime", ""],
          ['learn_about_runtime({"key":"context_window_tokens"})', "Inspected runtime", "context_window_tokens"],
          ['cron({"action":"add","name":"Daily digest","message":"private prompt"})', "Created schedule", "Daily digest"],
          ['cron({"action":"remove","name":"Daily digest"})', "Removed schedule", "Daily digest"],
          ['create_goal({"objective":"private objective","ui_summary":"Benchmark memory"})', "Set goal", "Benchmark memory"],
          ['update_goal({"action":"complete","recap":"private recap"})', "Updated goal", "complete"],
          ['write_stdin({"session_id":"legacy-1234567890-secret","chars":"private input"})', "Write stdin", ""],
          ['list_exec_sessions({})', "Listed commands", ""],
          ['search_sessions({"query":"quarterly roadmap"})', "Searched chats", "“quarterly roadmap”"],
          ['read_session({"session_key":"@mira"})', "Read chat", "@mira"],
          ['read_session({"session_key":"websocket:private-room-123","query":"deploy"})', "Read chat", "“deploy”"],
          ['read_session({"session_key":"websocket:private-room-123"})', "Read chat", ""],
          ['send_session_message({"to":"@mira","content":"private message body"})', "Messaged chat", "@mira"],
          ['local_trigger({"action":"create","name":"PR watcher","trigger_id":"private-trig-1"})', "Created trigger", "PR watcher"],
          ['local_trigger({"action":"remove","name":"PR watcher","trigger_id":"private-trig-1"})', "Removed trigger", "PR watcher"],
          ['local_trigger({"action":"enable","name":"PR watcher","trigger_id":"private-trig-1"})', "Enabled trigger", "PR watcher"],
          ['local_trigger({"action":"disable","name":"PR watcher","trigger_id":"private-trig-1"})', "Disabled trigger", "PR watcher"],
          ['local_trigger({"action":"list"})', "Checked triggers", ""],
          ['tool_search({"query":"linear issues"})', "Searched tools", "“linear issues”"],
          ['call_tool({"name":"custom_report","arguments":{"secret":"private payload"}})', "Custom report", ""],
          ['call_tool({})', "Called tool", ""],
          ['screenshot({"path":"artifacts/home.png"})', "Captured screen", ""],
          ['third_party_sync({"token":"secret","payload":"private payload"})', "Third party sync", ""],
        ] as const;

        for (const [line, label, detail] of cases) {
          const presentation = describeRun(line);
          expect(presentation.label, line).toBe(label);
          expect(presentation.detail, line).toBe(detail);
          expect(`${presentation.label} ${presentation.detail}`, line).not.toMatch(/[{}]|private|tool-results/);
        }
      });

      it("uses human status copy across tool lifecycle states", () => {
        const cases = [
          ["running", "Generating image"],
          ["done", "Generated image"],
          ["error", "Image generation failed"],
        ] as const;

        for (const [status, label] of cases) {
          expect(describeRun('generate_image({"prompt":"private"})', status).label, status).toBe(label);
        }
      });

      it("groups collected source searches and repeated subtask checks while separating distinct actions", () => {
        const first = parseGenericToolTrace(
          'grep({"pattern":"July","path":"/Users/test/.nanobot/tool-results/session/call_first.txt"})',
        )!;
        const second = parseGenericToolTrace(
          'grep({"pattern":"OpenAI","path":"/Users/test/.nanobot/tool-results/session/call_second.txt"})',
        )!;
        const presentation = describeGenericToolRun([
          { trace: first, status: "done" },
          { trace: second, status: "done" },
        ], i18n.t);

        expect(presentation).toMatchObject({ label: "Reviewed", detail: "", aside: "2 files" });
        expect(JSON.stringify(presentation)).not.toContain("/Users/test");

        const groupKey = (line: string) => parseGenericToolTrace(line)!.groupKey;
        expect(groupKey('subagent("create")')).not.toBe(groupKey('subagent("check")'));
        expect(groupKey('subagent("send")')).not.toBe(groupKey('subagent("cancel")'));
        expect(groupKey('subagent("check")')).toBe(groupKey('subagent("check")'));

        const triggerKey = (action: string) => groupKey(`local_trigger({"action":"${action}","name":"Watcher"})`);
        expect(triggerKey("create")).not.toBe(triggerKey("remove"));
        expect(triggerKey("enable")).not.toBe(triggerKey("disable"));
        expect(triggerKey("list")).toBe(triggerKey("list"));

        const sessionSearchA = parseGenericToolTrace('search_sessions({"query":"alpha"})')!;
        const sessionSearchB = parseGenericToolTrace('search_sessions({"query":"beta"})')!;
        expect(describeGenericToolRun([
          { trace: sessionSearchA, status: "done" },
          { trace: sessionSearchB, status: "done" },
        ], i18n.t)).toMatchObject({ label: "Searched chats", detail: "", aside: "2 searches" });

        const toolSearchA = parseGenericToolTrace('tool_search({"query":"github"})')!;
        const toolSearchB = parseGenericToolTrace('tool_search({"query":"linear"})')!;
        expect(describeGenericToolRun([
          { trace: toolSearchA, status: "done" },
          { trace: toolSearchB, status: "done" },
        ], i18n.t)).toMatchObject({ label: "Searched tools", detail: "", aside: "2 searches" });
      });

      it("leaves specialized tools to their dedicated activity surfaces", () => {
        for (const line of [
          'web_search({"query":"nanobot"})',
          'web_fetch({"url":"https://example.com"})',
          'exec({"command":"date"})',
          'exec_session({"session_id":"012345abcdef"})',
          'write_file({"path":"README.md"})',
          'edit_file({"path":"README.md"})',
          'apply_patch({"patch":"private"})',
          'run_cli_app({"name":"github"})',
          'mcp_browser_click({"text":"private"})',
        ]) {
          expect(parseGenericToolTrace(line), line).toBeNull();
        }
      });

      it("localizes labels and counts without translating raw search text", async () => {
        try {
          await setAppLanguage("zh-CN");
          const first = parseGenericToolTrace('grep({"pattern":"release notes"})')!;
          const second = parseGenericToolTrace('grep({"pattern":"API changes"})')!;

          expect(describeGenericToolRun([
            { trace: first, status: "done" },
            { trace: second, status: "done" },
          ], i18n.t)).toMatchObject({
            label: "搜索",
            aside: "2 次搜索",
          });
        } finally {
          await setAppLanguage("en");
        }
      });

      it("redacts sensitive credentials from activity text before rendering", () => {
        const cases = [
          ["Authorization: Bearer top-secret-token", "Authorization: <redacted>"],
          ["API_KEY=sk-proj-1234567890abcdef", "API_KEY=<redacted>"],
          ["--token xoxb-1234567890-secret", "--token <redacted>"],
          ["https://user:password@example.com/file?access_token=signed-secret", "https://<redacted>@example.com/file?access_token=<redacted>"],
          ["github ghp_1234567890abcdefghijkl", "github <redacted>"],
          ["aws AKIA1234567890ABCDEF", "aws <redacted>"],
          ["telegram 123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcd", "telegram <redacted>"],
        ] as const;

        for (const [input, expected] of cases) {
          expect(redactActivityText(input), input).toBe(expected);
        }
      });
    });
  });

  describe("mcp-activity-model", () => {
    describe("describeMcpActivity", () => {
      it.each([
        ["browser_navigate", { url: "https://example.com/docs" }, "done", "Opened", "example.com/docs"],
        ["browser_click", { element: "Submit" }, "running", "Clicking", "Submit"],
        ["browser_snapshot", {}, "done", "Inspected page", undefined],
        ["browser_screenshot", {}, "done", "Captured screen", undefined],
        ["browser_press_key", { key: "Enter" }, "error", "Press failed", "Enter"],
      ] as const)("turns %s into user-facing activity copy", (tool, args, status, action, target) => {
        expect(describeMcpActivity(tool, args, status, i18n.t)).toEqual({ action, target });
      });

      it("does not expose entered text in the activity timeline", () => {
        expect(describeMcpActivity(
          "browser_fill",
          { element: "Password", text: "not-for-the-timeline" },
          "done",
          i18n.t,
        )).toEqual({ action: "Typed", target: "Password" });
      });

      it("drops URL credentials and query parameters from browser activity", () => {
        expect(describeMcpActivity(
          "browser_navigate",
          { url: "https://user:password@example.com/docs?token=private#section" },
          "done",
          i18n.t,
        )).toEqual({ action: "Opened", target: "example.com/docs" });
      });

      it("humanizes unknown tool names instead of exposing function syntax", () => {
        expect(describeMcpActivity("browser_export_report", {}, "done", i18n.t)).toEqual({
          action: "Export report",
        });
      });

      it("localizes browser actions without translating targets", async () => {
        try {
          await setAppLanguage("zh-CN");

          expect(describeMcpActivity(
            "browser_fill",
            { element: "Password", text: "not-for-the-timeline" },
            "done",
            i18n.t,
          )).toEqual({ action: "输入", target: "Password" });
        } finally {
          await setAppLanguage("en");
        }
      });
    });
  });

  describe("tool-traces", () => {
    describe("tool trace identity", () => {
      it("treats persisted and live JSON formatting as the same call", () => {
        const persisted = 'web_search({"query": "site:linkedin.com/company Evomap startup", "count": 10})';
        const live = 'web_search({"query":"site:linkedin.com/company Evomap startup","count":10})';

        expect(canonicalToolTrace(persisted)).toBe(canonicalToolTrace(live));
        expect(mergeUniqueToolTraceLines([persisted], [live])).toEqual({
          traces: [persisted],
          added: false,
        });
      });

      it("keeps genuinely different calls separate", () => {
        const first = 'web_search({"query":"nanobot"})';
        const second = 'web_search({"query":"nanobot cloud"})';

        expect(mergeUniqueToolTraceLines([first], [second])).toEqual({
          traces: [first, second],
          added: true,
        });
      });

      it("replaces an empty streaming placeholder when hosted search arguments arrive", () => {
        expect(mergeToolProgress(
          ["web_search()"],
          [{ phase: "start", call_id: "ws-1", name: "web_search", arguments: {} }],
          ['web_search({"query":"nanobot news"})'],
          [{
            phase: "end",
            call_id: "ws-1",
            name: "web_search",
            arguments: { query: "nanobot news" },
          }],
        ).traces).toEqual(['web_search({"query":"nanobot news"})']);
      });
    });
  });

  describe("trace-activity-model", () => {
    function describeTrace(line: string, status: GenericToolStatus = "done") {
      return describeTraceLine(line, status, i18n.t);
    }

    describe("trace activity semantics", () => {
      it("describes tool traces and status-aware search variants as safe single activity lines", () => {
        expect(describeTrace("web_search()").label).toBe("Searched web");

        const cases = [
          ['web_search({"query":"nanobot latest release"})', "done", "Searched web", "nanobot latest release"],
          ['web_fetch({"url":"https://example.com/docs?token=private"})', "done", "Read", "example.com/docs"],
          ['read_file({"path":"/Users/alice/project/README.md"})', "done", "Read", "~/project/README.md"],
          ['exec({"command":"date +%Y-%m-%d"})', "done", "Checked time", ""],
          ['exec_command({"cmd":"API_KEY=secret npm test"})', "running", "Running", "npm test"],
          ['write_file({"path":"/home/alice/project/output.txt"})', "done", "Wrote", "~/project/output.txt"],
          ['apply_patch({"file_path":"src/app.tsx","patch":"private"})', "error", "Edit failed", "src/app.tsx"],
          ['third_party_sync({"token":"secret","payload":"private"})', "done", "Third party sync", ""],
          ["Finished collecting results", "done", "Done", "Finished collecting results"],
        ] as const;
        for (const [line, status, label, detail] of cases) {
          const result = describeTrace(line, status);
          expect(result, line).toMatchObject({ label, detail });
          expect(`${result.label} ${result.detail}`, line).not.toMatch(/[{}]|private|\/Users\/alice|\/home\/alice/);
        }
        const envCommand = describeTrace('exec_command({"cmd":"API_KEY=secret npm test"})', "running");
        expect(envCommand).toMatchObject({ label: "Running", detail: "npm test", fullDetail: "API_KEY=•••• npm test" });
        expect(JSON.stringify(envCommand)).not.toContain("secret");

        for (const [status, label] of [
          ["running", "Searching web"],
          ["done", "Searched web"],
          ["error", "Search web failed"],
        ] as const) {
          expect(describeTrace('web_search({"query":"status test"})', status), `web_search:${status}`)
            .toMatchObject({ label, detail: "status test" });
        }

        for (const [status, label] of [
          ["running", "Searching X"],
          ["done", "Searched X"],
          ["error", "Search X failed"],
        ] as const) {
          expect(describeTrace('x_search({"query":"status test"})', status), `x_search:${status}`)
            .toMatchObject({ label, detail: "status test" });
        }

        const query = "site:linkedin.com/company Evomap startup\nsite:linkedin.com/company Evomap funding";
        expect(describeTrace(`web_search(${JSON.stringify({ query })})`)).toMatchObject({
          label: "Searched LinkedIn",
          detail: "Evomap startup\nEvomap funding",
        });
      });

      it("redacts URL credentials, private links, and multi-line command tails", () => {
        const publicResult = describeTrace(
          'web_fetch({"url":"https://user:password@example.com/docs?api_key=secret#section"})',
        );
        expect(publicResult).toMatchObject({ detail: "example.com/docs", host: "example.com" });
        expect(JSON.stringify(publicResult)).not.toMatch(/password|api_key|secret/);

        const privateResult = describeTrace('web_fetch({"url":"http://127.0.0.1:8765/private"})');
        expect(privateResult.url).toBeUndefined();
        expect(privateResult.detail).not.toContain("127.0.0.1");

        const scriptResult = describeTrace(
          'exec({"command":"npm test\\necho second-secret-line\\necho third-line"})',
        );
        expect(scriptResult).toMatchObject({
          label: "Command",
          detail: "npm test",
          aside: "3 lines",
        });
        expect(scriptResult.detail).not.toContain("second-secret-line");
      });

      it("localizes generated copy while preserving paths and commands", async () => {
        const previousLanguage = i18n.language;
        await setAppLanguage("zh-CN");
        try {
          expect(describeTrace('read_file({"path":"src/app.tsx"})')).toMatchObject({
            label: "读取",
            detail: "src/app.tsx",
          });
          expect(describeTrace('exec({"command":"bun test"})')).toMatchObject({
            label: "命令",
            detail: "bun test",
          });
        } finally {
          await i18n.changeLanguage(previousLanguage);
        }
      });
    });
  });
});

describe("diagram-runtime", () => {
  class RenderWorker {
    static instances: RenderWorker[] = [];
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessageerror: (() => void) | null = null;
    terminate = vi.fn();
    postMessage = vi.fn();
    constructor() { RenderWorker.instances.push(this); }
    reply(data: DiagramReply) { this.onmessage?.({ data } as MessageEvent); }
  }
  class DecodedImage {
    static instances: DecodedImage[] = [];
    src = "";
    decoding = "";
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    removeAttribute = vi.fn();
    decode = vi.fn(() => Promise.resolve());
    constructor() { DecodedImage.instances.push(this); }
  }
  const input: DiagramInput = { source: "flowchart LR\nA --> B", width: 500, fonts: { sans: "sans-serif", mono: "monospace", size: 16 } };
  const result: DiagramReply = { kind: "image", template: { content: '<path d="M0 0L20 20"/>', style: "fill:black", width: 100, height: 50, label: "Example" } };
  let requests: DiagramRequest[];
  function start(source = input.source) {
    const controller = new AbortController();
    const states: DiagramState[] = [];
    const request = requestDiagram({ ...input, source }, controller.signal, (state) => states.push(state));
    requests.push(request);
    request.setDemand("visible");
    return { request, states, controller };
  }

  function resetScenario() {
    requests.forEach((request) => request.dispose());
    requests = [];
    RenderWorker.instances = [];
    DecodedImage.instances = [];
    vi.clearAllTimers();
    vi.mocked(URL.createObjectURL).mockClear();
    vi.mocked(URL.revokeObjectURL).mockClear();
  }

  beforeEach(() => {
    requests = [];
    RenderWorker.instances = [];
    DecodedImage.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal("Worker", RenderWorker);
    vi.stubGlobal("Image", DecodedImage);
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:diagram-${DecodedImage.instances.length}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });
  afterEach(() => {
    requests.forEach((request) => request.dispose());
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("diagram runtime", () => {
    it("bounds concurrent rendering, prioritizes dialogs, handles timeouts, and retries load failures", () => {
      const jobs = Array.from({ length: 8 }, () => start());
      expect(RenderWorker.instances).toHaveLength(2);
      jobs[7].request.setDemand("dialog");
      jobs[0].controller.abort();
      expect(RenderWorker.instances[0].terminate).toHaveBeenCalledOnce();
      expect(RenderWorker.instances[1].terminate).not.toHaveBeenCalled();
      expect(RenderWorker.instances).toHaveLength(3);
      jobs[7].controller.abort();
      expect(RenderWorker.instances[2].terminate).toHaveBeenCalledOnce();
      resetScenario();

      const timedOut = start();
      const worker = RenderWorker.instances[0];
      const lateReply = worker.onmessage!;
      worker.reply({ kind: "started" });
      vi.advanceTimersByTime(2000);
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(timedOut.states.at(-1)).toEqual({ kind: "failed", reason: "deadline" });
      lateReply({ data: result } as MessageEvent);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      resetScenario();

      const loadFailed = start();
      vi.advanceTimersByTime(10_000);
      expect(loadFailed.states.at(-1)).toEqual({ kind: "failed", reason: "load" });
      expect(RenderWorker.instances[0].terminate).toHaveBeenCalledOnce();
      loadFailed.request.setDemand("none");
      loadFailed.request.setDemand("visible");
      expect(loadFailed.states.at(-1)).toEqual({ kind: "failed", reason: "load" });
      expect(RenderWorker.instances).toHaveLength(1);
      loadFailed.request.retry();
      expect(RenderWorker.instances).toHaveLength(2);
    });

    it("decodes before publishing, rebinds themes across visible diagrams, and disposes aborted or offscreen assets", async () => {
      const single = start();
      RenderWorker.instances[0].reply(result);
      expect(single.states.at(-1)?.kind).toBe("rendering");
      expect(RenderWorker.instances[0].terminate).toHaveBeenCalledOnce();
      DecodedImage.instances[0].onload?.();
      await Promise.resolve();
      expect(single.states.at(-1)).toMatchObject({ kind: "ready", image: { width: 100, label: "Example" } });
      single.request.setPalette({ "--pele-fg": "#eeeeee" });
      expect(RenderWorker.instances).toHaveLength(1);
      DecodedImage.instances[1].onload?.();
      await Promise.resolve();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:diagram-0");
      single.controller.abort();
      expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
      resetScenario();

      const jobs = Array.from({ length: 12 }, () => start());
      for (let index = 0; index < jobs.length; index++) {
        RenderWorker.instances[index].reply(result);
        expect(DecodedImage.instances).toHaveLength(index + 1);
        DecodedImage.instances[index].onload?.();
        await Promise.resolve();
        expect(jobs[index].states.at(-1)?.kind).toBe("ready");
      }
      const palettes: DiagramPalette[] = [
        { "--pele-bg": "hsl(210 40% 98%)", "--pele-fg": "hsl(222.2 84% 4.9%)", "--pele-accent": "rgb(12 34 56)" },
        { "--pele-fg": "#eee" },
      ];
      for (const palette of palettes) {
        const offset = DecodedImage.instances.length;
        const before = jobs.map(({ states }) => states.at(-1));
        jobs.forEach(({ request }) => request.setPalette(palette));
        expect(DecodedImage.instances).toHaveLength(offset + jobs.length);
        expect(jobs.map(({ states }) => states.at(-1))).toEqual(before);
        for (let index = 0; index < jobs.length; index++) DecodedImage.instances[offset + index].onload?.();
        await Promise.resolve();
        expect(jobs.map(({ states }) => states.at(-1))).toEqual(jobs.map((_, index) => ({
          kind: "ready", image: { url: `blob:diagram-${offset + index}`, width: 100, height: 50, label: "Example" },
        })));
      }
      expect(RenderWorker.instances).toHaveLength(jobs.length);
      jobs.forEach(({ controller }) => controller.abort());
      expect(URL.revokeObjectURL).toHaveBeenCalledTimes(36);
      resetScenario();

      const aborted = start();
      RenderWorker.instances[0].reply(result);
      const image = DecodedImage.instances[0];
      let resolve!: () => void;
      image.decode.mockImplementation(() => new Promise<void>((done) => { resolve = done; }));
      image.onload?.();
      aborted.controller.abort();
      resolve();
      await Promise.resolve();
      expect(aborted.states.some((state) => state.kind === "ready")).toBe(false);
      expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
      resetScenario();

      const offscreen = start();
      RenderWorker.instances[0].reply(result);
      DecodedImage.instances[0].onload?.();
      await Promise.resolve();
      offscreen.request.setDemand("none");
      expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
      expect(offscreen.states.at(-1)).toEqual({ kind: "waiting" });
      expect(RenderWorker.instances).toHaveLength(1);
      offscreen.request.setDemand("visible");
      expect(RenderWorker.instances).toHaveLength(2);
    });

    it("reserves replacement pixel and byte budgets while a new fence waits for shared capacity", async () => {
      for (const { budget, content, width, height } of [
        { budget: "pixels", content: "<path/>", width: 4000, height: 2000 },
        { budget: "bytes", content: `<path d="M0 0${" L1 1".repeat(190_000)}"/>`, width: 100, height: 50 },
      ]) {
        const jobs = Array.from({ length: 4 }, () => start());
        const large: DiagramReply = { kind: "image", template: { content, style: "fill:black", width, height, label: "Large graph" } };
        for (let index = 0; index < 3; index++) {
          RenderWorker.instances[index].reply(large);
          DecodedImage.instances[index].onload?.();
          await Promise.resolve();
          expect(jobs[index].states.at(-1)?.kind, budget).toBe("ready");
        }
        RenderWorker.instances[3].reply(large);
        expect(jobs[3].states.at(-1), budget).toEqual({ kind: "waiting" });
        expect(DecodedImage.instances, budget).toHaveLength(3);

        jobs.slice(0, 3).forEach(({ request }) => request.setPalette({ "--pele-fg": "#eeeeee" }));
        for (let index = 0; index < 3; index++) {
          expect(DecodedImage.instances, budget).toHaveLength(4 + index);
          expect(URL.revokeObjectURL, budget).not.toHaveBeenCalledWith(`blob:diagram-${index}`);
          DecodedImage.instances[3 + index].onload?.();
          await Promise.resolve();
          await Promise.resolve();
          expect(jobs[index].states.at(-1), budget).toMatchObject({ kind: "ready", image: { url: `blob:diagram-${3 + index}` } });
          expect(URL.revokeObjectURL, budget).toHaveBeenCalledWith(`blob:diagram-${index}`);
        }
        expect(jobs[3].states.at(-1), budget).toEqual({ kind: "waiting" });
        jobs[0].controller.abort();
        await Promise.resolve();
        expect(DecodedImage.instances, budget).toHaveLength(7);
        DecodedImage.instances[6].onload?.();
        await Promise.resolve();
        expect(jobs[3].states.at(-1)?.kind, budget).toBe("ready");
        expect(RenderWorker.instances, budget).toHaveLength(4);
        resetScenario();
      }
    });

    it("retains source-only failure when Worker is unavailable or source exceeds the budget", () => {
      const oversized = start("a".repeat(50_001));
      expect(oversized.states.at(-1)).toEqual({ kind: "failed", reason: "limit" });
      vi.stubGlobal("Worker", undefined);
      const unavailable = start();
      expect(unavailable.states.at(-1)).toEqual({ kind: "failed", reason: "capability" });
      expect(RenderWorker.instances).toHaveLength(0);
    });
  });
});
