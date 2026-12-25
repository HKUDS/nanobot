import type { TFunction } from "i18next";
import type { CliAppInfo, SubagentTaskSnapshot, ToolProgressEvent, UIMessage } from "@/lib/types";
import { isReasoningOnlyAssistant } from "@/lib/activity-timeline";
import { canonicalToolTrace, formatToolCallTrace } from "@/lib/tool-traces";

import { clockSleepSeconds, isClockInterrupted } from "./clock-activity-model";
import {
  execEventCommand,
  isExecSessionError,
  passiveRunningCheckSessionId,
  passiveSessionFollowupId,
  sessionIdFromExecResult,
  toolEventName,
} from "./exec-session-model";
import { isCancelledNoNetEdit, type FileEditSummary } from "./FileEditRow";
import { parseGenericToolTrace, type GenericToolRunItem, type GenericToolStatus } from "./generic-tool-model";
import {
  CLI_RUN_TOOL_NAMES,
  formatBrandName,
  isFileEditTraceLine,
  parseInlineTraceArgs,
  parseToolEventArgs,
  phaseStatus,
  resolveMcpCall,
  SHELL_TOOL_NAMES,
  splitMcpToolName,
  STATUS_RANK,
  toolProgressError,
  traceLines,
  type BranchColorToken,
  type McpServer,
} from "./tool-event-utils";
import { webSearchRunsByTraceLine, type WebSearchRunModel } from "./web-search-model";

type TrajectoryNodeKind =
  | "reasoning"
  | "command"
  | "command-merge"
  | "command-wait"
  | "inspect"
  | "file-edit"
  | "subagent-fork"
  | "subagent-send"
  | "subagent-wait"
  | "subagent-merge"
  | "web-search"
  | "tool"
  | "model";

export interface TrajectoryBranchEdge {
  id: string;
  lane: number;
  color: BranchColorToken;
  kind: "async" | "parallel" | "sync-to-branch";
  fromRow: number;
  forkAtRow?: number;
  toRow: number | null;
  joinAfterRow?: number;
  outcome: "merged" | "open" | "error" | "stopped";
}

type TrajectoryRowPayload =
  | { type: "reasoning"; message: UIMessage }
  | { type: "model"; message: UIMessage }
  | { type: "file-edit"; edit: FileEditSummary }
  | { type: "generic-group"; items: GenericToolRunItem[] }
  | { type: "web-search"; run: WebSearchRunModel }
  | { type: "exec-session"; event: ToolProgressEvent; commandOverride?: string }
  | { type: "exec-session-checks"; events: ToolProgressEvent[] }
  | { type: "clock"; event?: ToolProgressEvent; status: GenericToolStatus; error?: string }
  | { type: "trace-line"; line: string; status: GenericToolStatus; error?: string; result?: unknown }
  | { type: "catalog-cli"; name: string; args: string[]; json: boolean; status: GenericToolStatus; app?: CliAppInfo }
  | { type: "catalog-mcp"; toolName: string; args: unknown; status: GenericToolStatus };

export interface TrajectoryRow {
  id: string;
  index: number;
  kind: TrajectoryNodeKind;
  lane: number;
  branchColor?: BranchColorToken;
  status: "running" | "done" | "error" | "stopped";
  mergeColor?: BranchColorToken;
  subagentLabel?: string;
  subagentTaskId?: string;
  payload: TrajectoryRowPayload;
}

export interface TrajectoryGraph {
  rows: TrajectoryRow[];
  branches: TrajectoryBranchEdge[];
  maxLane: number;
  hasBranches: boolean;
  hasLeadingParallel?: boolean;
  hasTrailingParallel?: boolean;
  stats: {
    commands: number;
    inspects: number;
    subagents: number;
    edits: number;
    totalAdded: number;
    totalDeleted: number;
    other: number;
  };
}

const BRANCH_COLORS: BranchColorToken[] = ["brand", "teal", "indigo"];
const SESSION_CHECK_FOLD_THRESHOLD = 5;

type SubagentTasks = ReadonlyMap<string, Pick<SubagentTaskSnapshot, "state" | "completed_at">>;

interface RawStep {
  id: string;
  startedAtMs: number;
  kind: TrajectoryNodeKind;
  status: "running" | "done" | "error" | "stopped";
  batchId?: string;
  spawnsSessionId?: string;
  spawnCommand?: string;
  followsSessionId?: string;
  closesSession?: boolean;
  spawnsSubagentKey?: string;
  waitsForSubagent?: boolean;
  subagentTaskId?: string;
  candidateSubagentTaskId?: string;
  subagentCheckOnly?: boolean;
  sendsSubagentKey?: string;
  closesSubagentKey?: string;
  cancelsSubagentKey?: string;
  branchTag?: string;
  payload: TrajectoryRowPayload;
}

const ACTIVE_SUBAGENT_TASK_STATES = new Set(["queued", "running", "stopping"]);

function readSessionKeyArg(event: ToolProgressEvent | undefined, line: string): string | undefined {
  const raw = event ? parseToolEventArgs(event) : parseInlineTraceArgs(line, "mcp");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = (raw as Record<string, unknown>).session_key;
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function extractSpawnedTaskId(result: unknown): string | undefined {
  if (typeof result !== "string") return undefined;
  return /\(id:\s*([A-Za-z0-9._-]+)[,)]/.exec(result)?.[1]
    ?? /session_key:\s*(?:websocket|subagent):([A-Za-z0-9._-]+)/.exec(result)?.[1];
}

function readSessionTaskState(result: unknown): string | undefined {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const value = (result as Record<string, unknown>).task_state;
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  }
  if (typeof result !== "string" || !result.includes("task_state")) return undefined;
  try {
    const parsed: unknown = JSON.parse(result);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>).task_state;
      return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isTerminalSessionEvent(event: ToolProgressEvent): boolean {
  if (event.phase === "error") return true;
  if (event.phase !== "end") return false;
  if (passiveRunningCheckSessionId(event)) return false;
  return true;
}

function extractRawSteps(
  messages: UIMessage[],
  fileEditsByMessage: Map<string, FileEditSummary[]>,
  active: boolean,
  cliAppsByName: Map<string, CliAppInfo>,
  subagentTasks?: SubagentTasks,
): RawStep[] {
  const steps: RawStep[] = [];

  messages.forEach((message, msgIndex) => {
    const isLastMsg = msgIndex === messages.length - 1;
    const msgActive = active && isLastMsg;

    if (message.activityKind === "model") {
      if (message.content.trim()) {
        steps.push({
          id: message.id,
          kind: "model",
          startedAtMs: message.createdAt,
          status: active && message.isStreaming ? "running" : "done",
          payload: { type: "model", message },
        });
      }
      return;
    }

    if (isReasoningOnlyAssistant(message)) {
      steps.push({
        id: message.id,
        kind: "reasoning",
        startedAtMs: message.createdAt,
        status: active && message.reasoningStreaming ? "running" : "done",
        payload: { type: "reasoning", message },
      });
      return;
    }

    if (message.kind !== "trace") return;

    const fileEdits = (fileEditsByMessage.get(message.id) ?? []).filter((edit) => !isCancelledNoNetEdit(edit));
    const suppressFileTraces = fileEdits.length > 0 || Boolean(message.fileEdits?.length);
    const events = message.toolEvents ?? [];
    const webSearchByLine = webSearchRunsByTraceLine(events);
    const renderedWebKeys = new Set<string>();

    type TraceItem = { line: string; event?: ToolProgressEvent };
    const stateByLine = new Map<string, { status: GenericToolStatus; error?: string; result?: unknown; event?: ToolProgressEvent }>();
    const entries: TraceItem[] = [];
    const lines = traceLines(message).filter((line) => !suppressFileTraces || !isFileEditTraceLine(line));

    if (events.length) {
      const seenCalls = new Map<string, number>();
      const dedupEvents: TraceItem[] = [];
      for (const event of events) {
        const line = formatToolCallTrace(event);
        if (!line) continue;
        const key = canonicalToolTrace(line);
        const st = phaseStatus(event.phase);
        const prev = stateByLine.get(key);
        if (!prev || STATUS_RANK[st] >= STATUS_RANK[prev.status]) {
          stateByLine.set(key, {
            status: st,
            error: st === "error" ? toolProgressError(event.error) : undefined,
            result: event.result,
            event,
          });
        }
        const name = toolEventName(event);
        if (suppressFileTraces && (name === "write_file" || name === "edit_file" || name === "apply_patch")) continue;
        const callKey = event.call_id ? `id:${event.call_id}` : `line:${key}`;
        const existingIdx = seenCalls.get(callKey);
        if (existingIdx !== undefined) {
          const prevEvent = dedupEvents[existingIdx].event;
          if (!prevEvent || STATUS_RANK[st] >= STATUS_RANK[phaseStatus(prevEvent.phase)]) {
            dedupEvents[existingIdx] = { line, event: { ...prevEvent, ...event } };
          }
        } else {
          seenCalls.set(callKey, dedupEvents.length);
          dedupEvents.push({ line, event });
        }
      }

      const queuesByLineKey = new Map<string, number[]>();
      dedupEvents.forEach((item, index) => {
        const key = canonicalToolTrace(item.line);
        const queue = queuesByLineKey.get(key) ?? [];
        queue.push(index);
        queuesByLineKey.set(key, queue);
      });

      const consumed = new Set<number>();
      for (const line of lines) {
        const key = canonicalToolTrace(line);
        const queue = queuesByLineKey.get(key);
        const matchedIdx = queue?.shift();
        if (matchedIdx !== undefined) {
          consumed.add(matchedIdx);
          entries.push(dedupEvents[matchedIdx]);
        } else {
          entries.push({ line });
        }
      }

      dedupEvents.forEach((item, index) => {
        if (!consumed.has(index)) entries.push(item);
      });
    } else {
      for (const line of lines) {
        entries.push({ line });
      }
    }

    const explicitBatchCounts = new Map<string, number>();
    for (const entry of entries) {
      const bId = entry.event?.batch_id;
      if (bId) explicitBatchCounts.set(bId, (explicitBatchCounts.get(bId) ?? 0) + 1);
    }
    const entryBatchIds: Array<string | undefined> = entries.map((entry) => {
      const bId = entry.event?.batch_id;
      return bId && (explicitBatchCounts.get(bId) ?? 0) >= 2 ? `${message.id}:${bId}` : undefined;
    });
    const effectiveBatchCounts = new Map<string, number>();
    for (const bId of entryBatchIds) {
      if (bId) effectiveBatchCounts.set(bId, (effectiveBatchCounts.get(bId) ?? 0) + 1);
    }

    let genericBuf: GenericToolRunItem[] = [];
    let genericBufBatchId: string | undefined;
    let genericBufFirstId: string | undefined;
    let genericBufFirstEvent: ToolProgressEvent | undefined;
    let genericBufFirstLine = "";
    const flushGeneric = (suffix: string) => {
      if (!genericBuf.length) return;
      const first = genericBuf[0];
      const family = first.trace.family;
      const name = first.trace.name;
      const status: "running" | "done" | "error" = genericBuf.some((item) => item.status === "error")
        ? "error"
        : genericBuf.some((item) => item.status === "running")
          ? "running"
          : "done";

      const action = first.trace.fields.find((f) => f.key === "action")?.value.toLowerCase();
      const labelField = first.trace.fields.find((f) => f.key === "label")?.value;
      const taskField = first.trace.fields.find((f) => f.key === "task")?.value;
      const taskPreview = taskField
        ? (taskField.replace(/\s+/g, " ").trim().length > 36
          ? `${taskField.replace(/\s+/g, " ").trim().slice(0, 35).trimEnd()}…`
          : taskField.replace(/\s+/g, " ").trim())
        : undefined;
      const rawArgs = (name === "subagent" || name === "read_session")
        ? (genericBufFirstEvent ? parseToolEventArgs(genericBufFirstEvent) : parseInlineTraceArgs(genericBufFirstLine, "mcp"))
        : null;
      const callArgs = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? rawArgs as Record<string, unknown> : null;
      const readSessionKey = name === "read_session" && typeof callArgs?.session_key === "string"
        ? callArgs.session_key.trim() || undefined : undefined;
      const readSubagentTaskId = readSessionKey?.startsWith("subagent:")
        ? readSessionKey.slice("subagent:".length).trim() || undefined : undefined;
      const candidateSubagentTaskId = readSessionKey?.startsWith("websocket:")
        ? readSessionKey.slice("websocket:".length).trim() || undefined : undefined;
      const readTaskState = name === "read_session" ? readSessionTaskState(genericBufFirstEvent?.result) : undefined;
      const knownWebsocketSubagentId = candidateSubagentTaskId
        && (subagentTasks?.has(candidateSubagentTaskId) || Boolean(readTaskState))
        ? candidateSubagentTaskId : undefined;
      const mergedSubagentTaskId = readSubagentTaskId ?? knownWebsocketSubagentId;
      const subagentCheckOnly = Boolean(
        (mergedSubagentTaskId || candidateSubagentTaskId)
        && readTaskState
        && ACTIVE_SUBAGENT_TASK_STATES.has(readTaskState),
      );
      const isSubagentFork = name === "spawn" || (name === "subagent" && action === "create");
      const waitsForSubagent = isSubagentFork && name === "subagent"
        && (callArgs?.wait === true || callArgs?.wait === "true");
      const spawnedTaskId = isSubagentFork ? extractSpawnedTaskId(genericBufFirstEvent?.result) : undefined;
      const isSubagentSend = name === "subagent" && action === "send";
      const isSubagentMerge = (name === "subagent" && action === "check") || Boolean(mergedSubagentTaskId);
      const isSubagentCancel = name === "subagent" && action === "cancel";
      const cancelTaskId = isSubagentCancel && typeof callArgs?.task_id === "string"
        ? callArgs.task_id.trim() || undefined : undefined;

      const isInspectTool = family === "read"
        || family === "list"
        || family === "file-search"
        || family === "content-search"
        || family === "memory"
        || name === "search_sessions"
        || name === "read_session"
        || name === "tool_search"
        || (name === "local_trigger" && (!action || action === "list"));

      const kind: TrajectoryNodeKind = isSubagentFork
        ? "subagent-fork"
        : isSubagentSend
          ? "subagent-send"
          : isSubagentMerge
            ? (subagentCheckOnly ? "subagent-wait" : "subagent-merge")
            : isInspectTool
              ? "inspect"
              : "tool";

      steps.push({
        id: `${message.id}:generic:${first.trace.groupKey}:${genericBufFirstId ?? suffix}`,
        startedAtMs: genericBufFirstEvent?.started_at_ms ?? message.createdAt,
        kind,
        status,
        ...(genericBufBatchId ? { batchId: genericBufBatchId } : {}),
        ...(isSubagentFork ? {
          spawnsSubagentKey: labelField || spawnedTaskId || `subagent:${suffix}`,
          ...(waitsForSubagent ? { waitsForSubagent: true } : {}),
          ...(spawnedTaskId ? { subagentTaskId: spawnedTaskId } : {}),
          branchTag: labelField || taskPreview || "subagent",
        } : {}),
        ...(isSubagentSend ? { sendsSubagentKey: labelField || "subagent", branchTag: labelField || "subagent" } : {}),
        ...(isSubagentMerge ? {
          closesSubagentKey: mergedSubagentTaskId || labelField || "subagent",
          ...(mergedSubagentTaskId ? { subagentTaskId: mergedSubagentTaskId } : {}),
          ...(subagentCheckOnly ? { subagentCheckOnly: true } : {}),
          branchTag: labelField || mergedSubagentTaskId || "subagent",
        } : {}),
        ...(candidateSubagentTaskId && !mergedSubagentTaskId ? {
          candidateSubagentTaskId,
          ...(subagentCheckOnly ? { subagentCheckOnly: true } : {}),
        } : {}),
        ...(isSubagentCancel ? {
          cancelsSubagentKey: cancelTaskId || labelField || "subagent",
          ...(cancelTaskId ? { subagentTaskId: cancelTaskId } : {}),
          branchTag: labelField || cancelTaskId || "subagent",
        } : {}),
        payload: { type: "generic-group", items: genericBuf },
      });
      genericBuf = [];
      genericBufBatchId = undefined;
      genericBufFirstId = undefined;
      genericBufFirstEvent = undefined;
      genericBufFirstLine = "";
    };

    let idx = 0;
    while (idx < entries.length) {
      const item = entries[idx];
      const event = item.event;
      const startedAtMs = event?.started_at_ms ?? message.createdAt;
      const line = item.line;
      const trimmed = line.trim();
      const traceKey = canonicalToolTrace(line);
      const isLastEntry = msgActive && idx === entries.length - 1;
      const entryBatchId = entryBatchIds[idx];

      const passiveId = event ? passiveRunningCheckSessionId(event) : undefined;
      if (passiveId) {
        let end = idx + 1;
        while (end < entries.length) {
          const nextEv = entries[end].event;
          if (!nextEv || passiveRunningCheckSessionId(nextEv) !== passiveId) break;
          end += 1;
        }
        if (end - idx >= SESSION_CHECK_FOLD_THRESHOLD) {
          flushGeneric(String(idx));
          const checks = entries.slice(idx, end).map((e) => e.event!);
          steps.push({
            id: `${message.id}:checks:${checks[0].call_id ?? idx}`,
            startedAtMs,
            kind: "command-wait",
            status: "done",
            followsSessionId: passiveId,
            closesSession: false,
            payload: { type: "exec-session-checks", events: checks },
          });
          idx = end;
          continue;
        }
      }

      if ((event && toolEventName(event) === "exec_session") || /^exec_session\(/.test(trimmed)) {
        flushGeneric(String(idx));
        const sessionEvent: ToolProgressEvent = event ?? {
          name: "exec_session",
          arguments: /^exec_session\((.*)\)$/.exec(trimmed)?.[1] ?? "",
          phase: isLastEntry ? "start" : "unknown",
        };
        const st = phaseStatus(sessionEvent.phase);
        const passiveSid = passiveSessionFollowupId(sessionEvent);
        const terminal = isTerminalSessionEvent(sessionEvent);
        const exitErr = isExecSessionError(sessionEvent);
        steps.push({
          id: `${message.id}:session:${sessionEvent.call_id ?? idx}`,
          startedAtMs,
          kind: terminal ? "command-merge" : "command-wait",
          status: exitErr ? "error" : st === "running" && active ? "running" : "done",
          followsSessionId: passiveSid,
          closesSession: terminal,
          payload: { type: "exec-session", event: sessionEvent },
        });
        idx += 1;
        continue;
      }

      const wsRun = webSearchByLine.get(traceKey);
      if (wsRun) {
        flushGeneric(String(idx));
        renderedWebKeys.add(wsRun.key);
        steps.push({
          id: `${message.id}:ws:${wsRun.key}`,
          startedAtMs,
          kind: "web-search",
          status: wsRun.status === "error" ? "error" : wsRun.status === "running" && msgActive ? "running" : "done",
          ...(entryBatchId ? { batchId: entryBatchId } : {}),
          payload: { type: "web-search", run: wsRun },
        });
        idx += 1;
        continue;
      }

      const evName = event ? toolEventName(event) : (trimmed.split("(", 1)[0] ?? "");
      if (evName.toLowerCase() === "clock") {
        flushGeneric(String(idx));
        const st = event ? phaseStatus(event.phase) : (isLastEntry ? "running" : "done");
        const status: GenericToolStatus = st === "running" && !msgActive ? "done" : st;
        steps.push({
          id: `${message.id}:clock:${event?.call_id ?? idx}`,
          startedAtMs,
          kind: clockSleepSeconds(event) > 0 ? "tool" : "inspect",
          status: status === "done" && isClockInterrupted(event) ? "stopped" : status,
          ...(entryBatchId ? { batchId: entryBatchId } : {}),
          payload: {
            type: "clock",
            event,
            status,
            error: status === "error" ? toolProgressError(event?.error) : undefined,
          },
        });
        idx += 1;
        continue;
      }
      if (CLI_RUN_TOOL_NAMES.has(evName)) {
        flushGeneric(String(idx));
        const rawArgs = event ? parseToolEventArgs(event) : parseInlineTraceArgs(trimmed, "cli");
        const rec = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : {};
        const cliName = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "cli";
        const cliArgs = Array.isArray(rec.args) ? rec.args.filter((a): a is string => typeof a === "string") : [];
        const st = event ? phaseStatus(event.phase) : (isLastEntry ? "running" : "done");
        steps.push({
          id: `${message.id}:cli:${event?.call_id ?? idx}`,
          startedAtMs,
          kind: "tool",
          status: st === "running" && !msgActive ? "done" : st,
          ...(entryBatchId ? { batchId: entryBatchId } : {}),
          payload: {
            type: "catalog-cli",
            name: cliName,
            args: cliArgs,
            json: rec.json === true || rec.json === "true",
            status: st === "running" && !msgActive ? "done" : st,
            app: cliAppsByName.get(cliName.toLowerCase()),
          },
        });
        idx += 1;
        continue;
      }

      const mcpCall = resolveMcpCall(evName, event ? parseToolEventArgs(event) : parseInlineTraceArgs(trimmed, "mcp"));
      if (mcpCall) {
        flushGeneric(String(idx));
        const st = event ? phaseStatus(event.phase) : (isLastEntry ? "running" : "done");
        steps.push({
          id: `${message.id}:mcp:${event?.call_id ?? idx}`,
          startedAtMs,
          kind: "tool",
          status: st === "running" && !msgActive ? "done" : st,
          ...(entryBatchId ? { batchId: entryBatchId } : {}),
          payload: {
            type: "catalog-mcp",
            toolName: mcpCall.toolName,
            args: mcpCall.args,
            status: st === "running" && !msgActive ? "done" : st,
          },
        });
        idx += 1;
        continue;
      }

      const genericTrace = parseGenericToolTrace(line);
      if (genericTrace) {
        const eventStatus = event ? phaseStatus(event.phase) : undefined;
        const state = eventStatus
          ? {
              status: eventStatus,
              error: eventStatus === "error" ? toolProgressError(event?.error) : undefined,
              result: event?.result,
            }
          : stateByLine.get(traceKey);
        const fallbackStatus: GenericToolStatus = isLastEntry ? "running" : "done";
        const itemObj: GenericToolRunItem = {
          trace: genericTrace,
          status: state?.status === "running" && !msgActive ? "done" : state?.status ?? fallbackStatus,
          error: state?.error,
        };
        const prev = genericBuf[genericBuf.length - 1];
        const isSubagentReadNode = (name: string | undefined, ev: typeof event, raw: string | undefined) => {
          const key = name === "read_session" ? readSessionKeyArg(ev, raw ?? "") : undefined;
          return Boolean(key && (key.startsWith("subagent:") || key.startsWith("websocket:")));
        };
        const isSubagentNode = genericTrace.name === "spawn"
          || genericTrace.name === "subagent"
          || isSubagentReadNode(genericTrace.name, event, line);
        const unfoldParallel = Boolean(entryBatchId && (effectiveBatchCounts.get(entryBatchId) ?? 0) <= 4);
        if (
          prev
          && (
            isSubagentNode
            || prev.trace.name === "spawn"
            || prev.trace.name === "subagent"
            || isSubagentReadNode(prev.trace.name, genericBufFirstEvent, genericBufFirstLine)
            || genericBufBatchId !== entryBatchId
            || unfoldParallel
            || prev.trace.groupKey !== itemObj.trace.groupKey
          )
        ) {
          flushGeneric(String(idx));
        }
        if (!genericBuf.length) {
          genericBufBatchId = entryBatchId;
          genericBufFirstId = event?.call_id ?? String(idx);
          genericBufFirstEvent = event;
          genericBufFirstLine = line;
        }
        genericBuf.push(itemObj);
        idx += 1;
        continue;
      }

      flushGeneric(String(idx));
      const eventStatus = event ? phaseStatus(event.phase) : undefined;
      const state = eventStatus
        ? {
            status: eventStatus,
            error: eventStatus === "error" ? toolProgressError(event?.error) : undefined,
            result: event?.result,
          }
        : stateByLine.get(traceKey);
      const st = state?.status ?? (isLastEntry ? "running" : "done");
      const effectiveStatus: GenericToolStatus = st === "running" && !msgActive ? "done" : st;
      const isShell = SHELL_TOOL_NAMES.has(evName.toLowerCase());
      const spawnedSid = event && toolEventName(event) === "exec" && event.phase === "end"
        ? sessionIdFromExecResult(event.result)
        : undefined;
      steps.push({
        id: `${message.id}:trace:${event?.call_id ?? idx}`,
        startedAtMs,
        kind: isShell ? "command" : /fetch|read|open/i.test(evName) ? "inspect" : "tool",
        status: effectiveStatus,
        ...(entryBatchId ? { batchId: entryBatchId } : {}),
        ...(spawnedSid ? { spawnsSessionId: spawnedSid, spawnCommand: execEventCommand(event!) } : {}),
        payload: {
          type: "trace-line",
          line,
          status: effectiveStatus,
          error: state?.error,
          result: state?.result,
        },
      });
      idx += 1;
    }

    flushGeneric("tail");

    for (const wsRun of webSearchByLine.values()) {
      if (renderedWebKeys.has(wsRun.key)) continue;
      steps.push({
        id: `${message.id}:ws:${wsRun.key}:event`,
        startedAtMs: message.createdAt,
        kind: "web-search",
        status: wsRun.status === "error" ? "error" : wsRun.status === "running" && msgActive ? "running" : "done",
        payload: { type: "web-search", run: wsRun },
      });
    }

    for (const edit of fileEdits) {
      steps.push({
        id: `${message.id}:edit:${edit.key}`,
        startedAtMs: message.createdAt,
        kind: "file-edit",
        status: edit.status === "error" ? "error" : edit.status === "editing" && active ? "running" : "done",
        payload: { type: "file-edit", edit },
      });
    }
  });

  return steps;
}

export function buildTrajectoryGraph(
  messages: UIMessage[],
  fileEditsByMessage: Map<string, FileEditSummary[]>,
  active: boolean,
  outcome: "stopped" | undefined,
  cliAppsByName: Map<string, CliAppInfo>,
  subagentTasks?: SubagentTasks,
): TrajectoryGraph {
  const raw = extractRawSteps(messages, fileEditsByMessage, active, cliAppsByName, subagentTasks);

  const lastSessionFollowup = new Map<string, number>();
  raw.forEach((step, idx) => {
    if (step.followsSessionId) lastSessionFollowup.set(step.followsSessionId, idx);
  });
  const squashed: RawStep[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const current = raw[i];
    const next = raw[i + 1];
    if (
      current.spawnsSessionId
      && next?.followsSessionId === current.spawnsSessionId
      && next.payload.type === "exec-session"
      && lastSessionFollowup.get(current.spawnsSessionId) === i + 1
    ) {
      squashed.push({
        id: current.id,
        startedAtMs: current.startedAtMs,
        kind: "command",
        status: next.status,
        payload: {
          type: "exec-session",
          event: next.payload.event,
          commandOverride: current.spawnCommand,
        },
      });
      i += 1;
      continue;
    }
    squashed.push(current);
  }

  const followupIndicesBySession = new Map<string, number[]>();
  const lastSubagentFollowup = new Map<string, number>();
  squashed.forEach((step, idx) => {
    if (step.followsSessionId) {
      const list = followupIndicesBySession.get(step.followsSessionId) ?? [];
      list.push(idx);
      followupIndicesBySession.set(step.followsSessionId, list);
    }
    const subKey = step.closesSubagentKey ?? step.candidateSubagentTaskId ?? step.cancelsSubagentKey;
    if (subKey) lastSubagentFollowup.set(step.subagentTaskId ?? subKey, idx);
  });

  interface ActiveBranch {
    key: string;
    lane: number;
    color: BranchColorToken;
    fromRow: number;
    command?: string;
    label?: string;
    taskId?: string;
    kind: "session" | "subagent";
  }

  const activeBranches = new Map<string, ActiveBranch>();
  const mergedSubagentIds = new Set<string>();
  const usedLanes = new Set<number>();
  const everUsedLanes = new Set<number>();
  let colorCursor = 0;

  const allocLane = (): { lane: number; color: BranchColorToken } => {
    let lane = 1;
    while (usedLanes.has(lane)) lane += 1;
    usedLanes.add(lane);
    everUsedLanes.add(lane);
    const color = BRANCH_COLORS[colorCursor % BRANCH_COLORS.length];
    colorCursor += 1;
    return { lane, color };
  };

  const allocInheritedLane = (keepOpen = false): { lane: number; color: BranchColorToken } => {
    let lane = 1;
    while (everUsedLanes.has(lane) || usedLanes.has(lane)) lane += 1;
    everUsedLanes.add(lane);
    if (keepOpen) usedLanes.add(lane);
    const color = BRANCH_COLORS[colorCursor % BRANCH_COLORS.length];
    colorCursor += 1;
    return { lane, color };
  };

  const findSubagentBranch = (key: string, taskId?: string): ActiveBranch | undefined => {
    const exact = activeBranches.get(`subagent:${key}`);
    if (exact) return exact;
    const byTaskId = [...activeBranches.values()].find(
      (b) => b.kind === "subagent" && Boolean(b.taskId) && (b.taskId === taskId || b.taskId === key),
    );
    if (byTaskId) return byTaskId;
    const subagents = [...activeBranches.values()].filter((b) => b.kind === "subagent");
    if (subagents.length === 1) {
      const only = subagents[0];
      if (!taskId || !only.taskId || only.taskId === taskId) return only;
    }
    return undefined;
  };

  const matchesActiveSubagentCandidate = (step: RawStep): boolean => Boolean(
    step.candidateSubagentTaskId
    && [...activeBranches.values()].some(
      (branch) => branch.kind === "subagent" && branch.taskId === step.candidateSubagentTaskId,
    ),
  );

  const rows: TrajectoryRow[] = [];
  const branches: TrajectoryBranchEdge[] = [];
  let maxLane = 0;

  let statsCommands = 0;
  let statsInspects = 0;
  let statsOther = 0;

  const emitParallelBatch = (batchSteps: RawStep[], subagentWait: boolean) => {
    const batchStartRow = rows.length;
    const batchEndRow = batchStartRow + batchSteps.length - 1;
    const allocatedBatchLanes: number[] = [];

    batchSteps.forEach((bStep, offset) => {
      const bRowIndex = batchStartRow + offset;
      if (subagentWait) statsOther += 1;
      else if (bStep.kind === "command" || bStep.kind === "command-merge" || bStep.kind === "command-wait") statsCommands += 1;
      else if (bStep.kind === "inspect" || bStep.kind === "web-search") statsInspects += 1;
      else if (bStep.kind === "tool") statsOther += 1;

      if (!subagentWait && offset === 0) {
        rows.push({
          id: bStep.id,
          index: bRowIndex,
          kind: bStep.kind,
          lane: 0,
          status: bStep.status,
          payload: bStep.payload,
        });
        return;
      }

      let lane: number;
      let color: BranchColorToken;
      if (allocatedBatchLanes.length < 3) {
        ({ lane, color } = allocLane());
        allocatedBatchLanes.push(lane);
        maxLane = Math.max(maxLane, lane);
      } else {
        lane = allocatedBatchLanes[allocatedBatchLanes.length - 1];
        color = BRANCH_COLORS[(subagentWait ? offset : offset - 1) % BRANCH_COLORS.length];
      }

      const isRunning = active && bStep.status === "running";
      const isStopped = !active && outcome === "stopped" && bStep.status === "running";
      const isError = bStep.status === "error";
      const edgeColor: BranchColorToken = isError ? "error" : isStopped ? "stopped" : color;

      rows.push({
        id: bStep.id,
        index: bRowIndex,
        kind: subagentWait ? "subagent-fork" : bStep.kind,
        lane,
        branchColor: edgeColor,
        status: subagentWait && isStopped ? "stopped" : bStep.status,
        ...(subagentWait ? {
          subagentLabel: bStep.branchTag,
          ...(bStep.subagentTaskId ? { subagentTaskId: bStep.subagentTaskId } : {}),
        } : {}),
        payload: bStep.payload,
      });
      branches.push({
        id: subagentWait ? `subagent-wait:${bStep.spawnsSubagentKey}:from-${bRowIndex}` : `parallel:${bStep.batchId}:${bStep.id}`,
        lane,
        color: edgeColor,
        kind: "parallel",
        fromRow: bRowIndex,
        forkAtRow: subagentWait ? bRowIndex : batchStartRow,
        toRow: isRunning || (subagentWait && isStopped) ? null : batchEndRow,
        joinAfterRow: batchEndRow,
        outcome: isError ? "error" : isRunning ? "open" : isStopped ? "stopped" : "merged",
      });
    });

    for (const lane of allocatedBatchLanes) usedLanes.delete(lane);
  };

  const mergeCompletedSubagents = (index: number) => {
    if (!subagentTasks) return;
    const next = squashed[index];
    for (const branch of activeBranches.values()) {
      if (!branch.taskId) continue;
      const task = subagentTasks.get(branch.taskId);
      if (!task || ACTIVE_SUBAGENT_TASK_STATES.has(task.state)) continue;
      if (next && (task.completed_at === null || task.completed_at * 1000 > next.startedAtMs)) continue;
      if ((lastSubagentFollowup.get(branch.taskId) ?? -1) >= index) continue;
      if (branch.label && (lastSubagentFollowup.get(branch.label) ?? -1) >= index) continue;
      activeBranches.delete(branch.key);
      usedLanes.delete(branch.lane);
      const stopped = task.state === "cancelled" || task.state === "interrupted";
      const failed = task.state === "error" || task.state === "incomplete";
      const lastRow = rows.length - 1;
      branches.push({
        id: `${branch.key}:from-${branch.fromRow}`,
        lane: branch.lane,
        color: stopped ? "stopped" : failed ? "error" : branch.color,
        kind: "async",
        fromRow: branch.fromRow,
        toRow: lastRow,
        joinAfterRow: lastRow,
        outcome: failed ? "error" : "merged",
      });
    }
  };

  for (let i = 0; i < squashed.length; i += 1) {
    const step = squashed[i];
    mergeCompletedSubagents(i);

    if (step.followsSessionId && !step.closesSession) {
      const followups = followupIndicesBySession.get(step.followsSessionId) ?? [];
      const hasLater = followups.some((pos) => pos > i);
      if (hasLater && activeBranches.has(`session:${step.followsSessionId}`)) {
        continue;
      }
    }

    if (
      step.batchId
      && !step.spawnsSessionId
      && !step.spawnsSubagentKey
      && !step.followsSessionId
      && !step.closesSubagentKey
      && !matchesActiveSubagentCandidate(step)
    ) {
      let end = i + 1;
      while (
        end < squashed.length
        && squashed[end].batchId === step.batchId
        && !squashed[end].spawnsSessionId
        && !squashed[end].spawnsSubagentKey
        && !squashed[end].followsSessionId
        && !squashed[end].closesSubagentKey
        && !matchesActiveSubagentCandidate(squashed[end])
      ) {
        end += 1;
      }
      if (end - i >= 2) {
        emitParallelBatch(squashed.slice(i, end), false);
        i = end - 1;
        continue;
      }
    }

    const rowIndex = rows.length;

    if (step.spawnsSessionId) {
      const followups = followupIndicesBySession.get(step.spawnsSessionId) ?? [];
      const overlaps = followups.length > 0 || active || outcome === "stopped";
      if (overlaps) {
        const { lane, color } = allocLane();
        maxLane = Math.max(maxLane, lane);
        activeBranches.set(`session:${step.spawnsSessionId}`, {
          key: `session:${step.spawnsSessionId}`,
          lane,
          color,
          fromRow: rowIndex,
          command: step.spawnCommand,
          kind: "session",
        });
        statsCommands += 1;
        rows.push({
          id: step.id,
          index: rowIndex,
          kind: "command",
          lane,
          branchColor: color,
          status: step.status,
          payload: step.payload,
        });
        continue;
      }
    }

    if (step.spawnsSubagentKey) {
      if (step.waitsForSubagent) {
        let end = i + 1;
        while (
          step.batchId
          && end < squashed.length
          && squashed[end].batchId === step.batchId
          && squashed[end].spawnsSubagentKey
          && squashed[end].waitsForSubagent
        ) {
          end += 1;
        }
        emitParallelBatch(squashed.slice(i, end), true);
        i = end - 1;
        continue;
      }

      const { lane, color } = allocLane();
      maxLane = Math.max(maxLane, lane);
      activeBranches.set(`subagent:${step.spawnsSubagentKey}`, {
        key: `subagent:${step.spawnsSubagentKey}`,
        lane,
        color,
        fromRow: rowIndex,
        label: step.branchTag,
        taskId: step.subagentTaskId,
        kind: "subagent",
      });
      statsOther += 1;
      rows.push({
        id: step.id,
        index: rowIndex,
        kind: "subagent-fork",
        lane,
        branchColor: color,
        status: step.status,
        subagentLabel: step.branchTag,
        ...(step.subagentTaskId ? { subagentTaskId: step.subagentTaskId } : {}),
        payload: step.payload,
      });
      continue;
    }

    if (step.sendsSubagentKey) {
      const match = findSubagentBranch(step.sendsSubagentKey);
      if (match) {
        const edgeColor: BranchColorToken = step.status === "error" ? "error" : match.color;
        branches.push({
          id: `${match.key}:sync-${step.id}`,
          lane: match.lane,
          color: edgeColor,
          kind: "sync-to-branch",
          fromRow: rowIndex,
          toRow: rowIndex,
          outcome: step.status === "error" ? "error" : "merged",
        });
        statsOther += 1;
        rows.push({
          id: step.id,
          index: rowIndex,
          kind: "subagent-send",
          lane: match.lane,
          branchColor: edgeColor,
          mergeColor: edgeColor,
          status: step.status,
          subagentLabel: match.label,
          payload: step.payload,
        });
        continue;
      }
    }

    if (step.cancelsSubagentKey) {
      const match = findSubagentBranch(step.cancelsSubagentKey, step.subagentTaskId);
      if (match) {
        activeBranches.delete(match.key);
        usedLanes.delete(match.lane);
        branches.push({
          id: `${match.key}:from-${match.fromRow}`,
          lane: match.lane,
          color: "stopped",
          kind: "async",
          fromRow: match.fromRow,
          toRow: null,
          outcome: "stopped",
        });
        statsOther += 1;
        rows.push({
          id: step.id,
          index: rowIndex,
          kind: "tool",
          lane: match.lane,
          branchColor: "stopped",
          status: "stopped",
          subagentLabel: match.label,
          payload: step.payload,
        });
        continue;
      }
    }

    if (step.followsSessionId) {
      const branch = activeBranches.get(`session:${step.followsSessionId}`);
      if (branch) {
        if (step.closesSession) {
          activeBranches.delete(branch.key);
          usedLanes.delete(branch.lane);
          const edgeColor: BranchColorToken = step.status === "error" ? "error" : branch.color;
          if (step.status === "error" && branch.fromRow >= 0 && rows[branch.fromRow]) {
            rows[branch.fromRow] = { ...rows[branch.fromRow], branchColor: "error" };
          }
          branches.push({
            id: `${branch.key}:from-${branch.fromRow}`,
            lane: branch.lane,
            color: edgeColor,
            kind: "async",
            fromRow: branch.fromRow,
            toRow: rowIndex,
            outcome: step.status === "error" ? "error" : "merged",
          });
          const payload: TrajectoryRowPayload = step.payload.type === "exec-session"
            ? {
                ...step.payload,
                commandOverride: branch.command,
              }
            : step.payload;
          rows.push({
            id: step.id,
            index: rowIndex,
            kind: "command-merge",
            lane: 0,
            status: step.status,
            mergeColor: edgeColor,
            payload,
          });
          continue;
        }
        rows.push({
          id: step.id,
          index: rowIndex,
          kind: "command-wait",
          lane: branch.lane,
          branchColor: branch.color,
          status: step.status,
          payload: step.payload.type === "exec-session"
            ? { ...step.payload, commandOverride: branch.command }
            : step.payload,
        });
        continue;
      }
      if (step.kind === "command-wait" && step.status === "running") {
        const { lane, color } = allocLane();
        maxLane = Math.max(maxLane, lane);
        activeBranches.set(`orphan:${step.id}`, {
          key: `orphan:${step.id}`,
          lane,
          color,
          fromRow: -1,
          kind: "session",
        });
        statsCommands += 1;
        rows.push({
          id: step.id,
          index: rowIndex,
          kind: "command-wait",
          lane,
          branchColor: color,
          status: step.status,
          payload: step.payload,
        });
        continue;
      }
    }

    if (step.closesSubagentKey || step.candidateSubagentTaskId) {
      const targetTaskId = step.subagentTaskId ?? step.candidateSubagentTaskId;
      const followupKey = targetTaskId ?? step.closesSubagentKey;
      const hasLaterFollowup = followupKey && (lastSubagentFollowup.get(followupKey) ?? -1) > i;
      const match = step.closesSubagentKey
        ? findSubagentBranch(step.closesSubagentKey, step.subagentTaskId)
        : [...activeBranches.values()].find(
          (branch) => branch.kind === "subagent" && branch.taskId === step.candidateSubagentTaskId,
        );
      if (match) {
        if (step.subagentCheckOnly) {
          if (hasLaterFollowup) continue;
          rows.push({
            id: step.id,
            index: rowIndex,
            kind: "subagent-wait",
            lane: match.lane,
            branchColor: match.color,
            status: step.status,
            subagentLabel: match.label,
            ...(match.taskId || targetTaskId ? { subagentTaskId: match.taskId ?? targetTaskId } : {}),
            payload: step.payload,
          });
          continue;
        }
        activeBranches.delete(match.key);
        usedLanes.delete(match.lane);
        mergedSubagentIds.add(match.key);
        if (match.taskId) mergedSubagentIds.add(match.taskId);
        if (targetTaskId) mergedSubagentIds.add(targetTaskId);
        if (step.closesSubagentKey) mergedSubagentIds.add(step.closesSubagentKey);
        const edgeColor: BranchColorToken = step.status === "error" ? "error" : match.color;
        if (step.status === "error" && match.fromRow >= 0 && rows[match.fromRow]) {
          rows[match.fromRow] = { ...rows[match.fromRow], branchColor: "error" };
        }
        branches.push({
          id: `${match.key}:from-${match.fromRow}`,
          lane: match.lane,
          color: edgeColor,
          kind: "async",
          fromRow: match.fromRow,
          toRow: rowIndex,
          outcome: step.status === "error" ? "error" : "merged",
        });
        rows.push({
          id: step.id,
          index: rowIndex,
          kind: "subagent-merge",
          lane: 0,
          status: step.status,
          mergeColor: edgeColor,
          subagentLabel: match.label,
          ...(match.taskId || targetTaskId ? { subagentTaskId: match.taskId ?? targetTaskId } : {}),
          payload: step.payload,
        });
        continue;
      }
      if (step.closesSubagentKey) {
        const alreadyMerged = Boolean(
          (targetTaskId && mergedSubagentIds.has(targetTaskId))
          || mergedSubagentIds.has(step.closesSubagentKey)
          || mergedSubagentIds.has(`subagent:${step.closesSubagentKey}`),
        );
        if (alreadyMerged) {
          rows.push({
            id: step.id,
            index: rowIndex,
            kind: "subagent-wait",
            lane: 0,
            status: step.status,
            subagentLabel: step.closesSubagentKey,
            ...(targetTaskId ? { subagentTaskId: targetTaskId } : {}),
            payload: step.payload,
          });
          continue;
        }
        if (step.subagentCheckOnly) {
          if (hasLaterFollowup) continue;
          const { lane, color } = allocInheritedLane(true);
          maxLane = Math.max(maxLane, lane);
          const inheritedKey = `subagent:${targetTaskId ?? step.closesSubagentKey}`;
          activeBranches.set(inheritedKey, {
            key: inheritedKey,
            lane,
            color,
            fromRow: -1,
            label: step.closesSubagentKey,
            taskId: targetTaskId,
            kind: "subagent",
          });
          rows.push({
            id: step.id,
            index: rowIndex,
            kind: "subagent-wait",
            lane,
            branchColor: color,
            status: step.status,
            subagentLabel: step.closesSubagentKey,
            ...(targetTaskId ? { subagentTaskId: targetTaskId } : {}),
            payload: step.payload,
          });
          continue;
        }
        const { lane, color } = allocInheritedLane(false);
        maxLane = Math.max(maxLane, lane);
        if (targetTaskId) mergedSubagentIds.add(targetTaskId);
        mergedSubagentIds.add(step.closesSubagentKey);
        const edgeColor: BranchColorToken = step.status === "error" ? "error" : color;
        branches.push({
          id: `subagent-inherited:${step.id}`,
          lane,
          color: edgeColor,
          kind: "async",
          fromRow: -1,
          toRow: rowIndex,
          outcome: step.status === "error" ? "error" : "merged",
        });
        rows.push({
          id: step.id,
          index: rowIndex,
          kind: "subagent-merge",
          lane: 0,
          status: step.status,
          mergeColor: edgeColor,
          subagentLabel: step.closesSubagentKey,
          ...(targetTaskId ? { subagentTaskId: targetTaskId } : {}),
          payload: step.payload,
        });
        continue;
      }
    }

    if (step.kind === "command" || step.kind === "command-merge" || step.kind === "command-wait") statsCommands += 1;
    else if (step.kind === "inspect" || step.kind === "web-search") statsInspects += 1;
    else if (step.kind === "tool") statsOther += 1;

    rows.push({
      id: step.id,
      index: rowIndex,
      kind: step.kind,
      lane: 0,
      status: step.status,
      payload: step.payload,
    });
  }

  mergeCompletedSubagents(squashed.length);
  for (const branch of activeBranches.values()) {
    const isStoppedBranch = !active && outcome === "stopped";
    if (isStoppedBranch && branch.fromRow >= 0 && rows[branch.fromRow]) {
      rows[branch.fromRow] = { ...rows[branch.fromRow], branchColor: "stopped" };
    }
    branches.push({
      id: `${branch.key}:from-${branch.fromRow}`,
      lane: branch.lane,
      color: isStoppedBranch ? "stopped" : branch.color,
      kind: "async",
      fromRow: branch.fromRow,
      toRow: null,
      outcome: active ? "open" : isStoppedBranch ? "stopped" : "merged",
    });
  }

  const allEdits = [...fileEditsByMessage.values()].flat().filter((edit) => !isCancelledNoNetEdit(edit));
  const totalAdded = allEdits.reduce((sum, edit) => sum + (edit.added || 0), 0);
  const totalDeleted = allEdits.reduce((sum, edit) => sum + (edit.deleted || 0), 0);
  const subagentLabels = new Set<string>();
  let unnamedSubagents = 0;
  for (const r of rows) {
    if (r.kind === "subagent-fork" || r.kind === "subagent-send" || r.kind === "subagent-wait" || r.kind === "subagent-merge") {
      if (r.subagentLabel) subagentLabels.add(r.subagentLabel);
      else if (r.kind === "subagent-fork") unnamedSubagents += 1;
    }
  }
  const statsSubagents = subagentLabels.size + unnamedSubagents;
  const hasLeadingParallel = branches.some((b) => b.kind === "parallel" && b.forkAtRow === 0);
  const hasTrailingParallel = rows.length > 0 && branches.some(
    (b) => b.kind === "parallel" && b.joinAfterRow === rows.length - 1,
  );

  return {
    rows,
    branches,
    maxLane,
    hasBranches: branches.length > 0,
    hasLeadingParallel,
    hasTrailingParallel,
    stats: {
      commands: statsCommands,
      inspects: statsInspects,
      subagents: statsSubagents,
      edits: allEdits.length,
      totalAdded,
      totalDeleted,
      other: statsOther,
    },
  };
}

export function describeLiveTrajectoryActivity(
  graph: TrajectoryGraph,
  mcpPresetsByName: Map<string, McpServer>,
  t: TFunction,
): string {
  const runningRows = graph.rows.filter((r) => r.status === "running");
  const runningLanes = new Set(runningRows.map((r) => r.lane));
  const openParallelCount = graph.branches.filter((b) => b.kind === "parallel" && b.outcome === "open").length;
  const openAsyncBranches = graph.branches.filter((b) => b.kind === "async" && b.outcome === "open");
  const distinctOpenAsync = openAsyncBranches.filter((b) => !runningLanes.has(b.lane));
  if (
    openParallelCount >= 1
    || runningRows.length + distinctOpenAsync.length >= 2
  ) {
    return t("message.activityLive.parallel", { defaultValue: "Running in parallel" });
  }
  const openBranchRow = openAsyncBranches.length === 1 && openAsyncBranches[0].fromRow >= 0
    ? graph.rows[openAsyncBranches[0].fromRow]
    : undefined;
  const focus = runningRows.at(-1) ?? openBranchRow ?? graph.rows.at(-1);
  if (!focus) {
    return t("message.activityLive.thinking", { defaultValue: "Thinking" });
  }
  if (focus.kind === "reasoning") return t("message.activityLive.thinking", { defaultValue: "Thinking" });
  if (focus.kind === "file-edit") return t("message.activityLive.editing", { defaultValue: "Editing" });
  if (focus.kind === "command" || focus.kind === "command-wait" || focus.kind === "command-merge") {
    return t("message.activityLive.command", { defaultValue: "Running command" });
  }
  if (focus.kind === "web-search") return t("message.activityLive.webSearch", { defaultValue: "Searching web" });
  if (focus.kind === "subagent-fork" || focus.kind === "subagent-send" || focus.kind === "subagent-wait" || focus.kind === "subagent-merge") {
    return t("message.activityLive.subagent", { defaultValue: "Running subtask" });
  }
  if (focus.payload.type === "clock") {
    return clockSleepSeconds(focus.payload.event) > 0
      ? t("message.activityLive.waiting", { defaultValue: "Waiting" })
      : t("message.agentActivity.checkingCurrentTime", { defaultValue: "Checking time" });
  }
  if (focus.payload.type === "catalog-mcp") {
    const { displayName } = splitMcpToolName(focus.payload.toolName, mcpPresetsByName);
    return t("message.activityLive.mcp", { name: displayName, defaultValue: "Calling {{name}}" });
  }
  if (focus.payload.type === "catalog-cli") {
    const displayName = focus.payload.app?.display_name || formatBrandName(focus.payload.name);
    return t("message.activityLive.cli", { name: displayName, defaultValue: "Running {{name}}" });
  }
  if (focus.payload.type === "generic-group") {
    const first = focus.payload.items[0]?.trace;
    if (first?.name === "generate_image") return t("message.activityLive.image", { defaultValue: "Generating image" });
    if (first?.family === "read" || first?.family === "list" || first?.name === "read_session") {
      return t("message.activityLive.reading", { defaultValue: "Reading" });
    }
    if (
      first?.family === "content-search"
      || first?.family === "file-search"
      || first?.family === "memory"
      || first?.name === "search_sessions"
      || first?.name === "tool_search"
    ) {
      return t("message.activityLive.searching", { defaultValue: "Searching" });
    }
  }
  if (focus.payload.type === "trace-line") {
    if (/^[a-z0-9_.-]*search\(/i.test(focus.payload.line.trim())) {
      return t("message.activityLive.webSearch", { defaultValue: "Searching web" });
    }
    if (/fetch|open/i.test(focus.payload.line)) {
      return t("message.activityLive.webFetch", { defaultValue: "Reading page" });
    }
  }
  return t("message.activityLive.working", { defaultValue: "Working" });
}
