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
const ACTIVE_SUBAGENT_TASK_STATES = new Set(["queued", "running", "stopping"]);

type SubagentTasks = ReadonlyMap<string, Pick<SubagentTaskSnapshot, "state" | "completed_at">>;
type GenericTrace = GenericToolRunItem["trace"];
type AgentLink =
  | { action: "fork"; key: string; label: string; taskId?: string; wait: boolean }
  | { action: "send" | "cancel" | "merge" | "poll" | "candidate"; key: string; taskId?: string };

interface RawStep extends Pick<TrajectoryRow, "id" | "kind" | "status" | "payload"> {
  startedAtMs: number;
  batchId?: string;
  groupKey?: string;
  spawn?: { sessionId: string; command?: string };
  followsSessionId?: string;
  agent?: AgentLink;
}

interface TraceEntry {
  line: string;
  key: string;
  event?: ToolProgressEvent;
}

function matchTraces(message: UIMessage, suppressFileTraces: boolean) {
  const stateByLine = new Map<string, ToolProgressEvent>();
  const calls = new Map<string, TraceEntry>();
  for (const event of message.toolEvents ?? []) {
    const line = formatToolCallTrace(event);
    if (!line) continue;
    const key = canonicalToolTrace(line);
    const rank = STATUS_RANK[phaseStatus(event.phase)];
    const state = stateByLine.get(key);
    if (!state || rank >= STATUS_RANK[phaseStatus(state.phase)]) stateByLine.set(key, event);

    if (suppressFileTraces && ["write_file", "edit_file", "apply_patch"].includes(toolEventName(event))) continue;
    const callKey = event.call_id ? `id:${event.call_id}` : `line:${key}`;
    const previous = calls.get(callKey)?.event;
    if (!previous || rank >= STATUS_RANK[phaseStatus(previous.phase)]) {
      calls.set(callKey, { line, key, event: previous ? { ...previous, ...event } : event });
    }
  }

  // Fill repeated lines in trace order, then append unmatched calls in first-seen order.
  const entries: TraceEntry[] = traceLines(message)
    .filter((line) => !suppressFileTraces || !isFileEditTraceLine(line))
    .map((line) => ({ line, key: canonicalToolTrace(line) }));
  const batchSizes = new Map<string, number>();
  if (!calls.size) return { entries, stateByLine, batchSizes };
  const slots = new Map<string, number[]>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const { key } = entries[i];
    const indices = slots.get(key) ?? [];
    indices.push(i);
    slots.set(key, indices);
  }
  for (const entry of calls.values()) {
    entries[slots.get(entry.key)?.pop() ?? entries.length] = entry;
    const batch = entry.event?.batch_id;
    if (batch) batchSizes.set(batch, (batchSizes.get(batch) ?? 0) + 1);
  }
  return { entries, stateByLine, batchSizes };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function extractSpawnedTaskId(result: unknown): string | undefined {
  if (typeof result !== "string") return undefined;
  return /\(id:\s*([A-Za-z0-9._-]+)[,)]/.exec(result)?.[1]
    ?? /session_key:\s*(?:websocket|subagent):([A-Za-z0-9._-]+)/.exec(result)?.[1];
}

function readSessionTaskState(result: unknown): string | undefined {
  if (typeof result === "string") {
    if (!result.includes("task_state")) return undefined;
    try {
      result = JSON.parse(result);
    } catch {
      return undefined;
    }
  }
  return text(record(result).task_state)?.toLowerCase();
}

function inspectionType(trace: GenericTrace) {
  const { family, name } = trace;
  if (family === "read" || family === "list" || name === "read_session") return "reading";
  if (
    family === "content-search"
    || family === "file-search"
    || family === "memory"
    || name === "search_sessions"
    || name === "tool_search"
  ) return "searching";
}

function genericDetails(
  trace: GenericTrace,
  { event, line }: TraceEntry,
  rawArgs: unknown,
  suffix: number | "tail",
  tasks?: SubagentTasks,
): Pick<RawStep, "kind" | "agent" | "groupKey"> {
  const { name, fields, groupKey } = trace;
  const action = fields.find((field) => field.key === "action")?.value.toLowerCase();
  const inspect = inspectionType(trace) || (name === "local_trigger" && (!action || action === "list"));
  const kind = inspect ? "inspect" : "tool";
  if (name !== "spawn" && name !== "subagent" && name !== "read_session") return { kind, groupKey };

  const args = record(event ? rawArgs : parseInlineTraceArgs(line, "mcp"));
  if (name === "read_session") {
    const key = text(args.session_key);
    if (!key || !(key.startsWith("subagent:") || key.startsWith("websocket:"))) return { kind, groupKey };
    const taskId = key.slice(key.indexOf(":") + 1).trim();
    if (!taskId) return { kind };
    const state = readSessionTaskState(event?.result);
    // A websocket read is only a subagent interaction if the task is known or currently on a branch.
    if (key.startsWith("websocket:") && !state && !tasks?.has(taskId)) {
      return { kind, agent: { action: "candidate", key: taskId, taskId } };
    }
    const checking = state && ACTIVE_SUBAGENT_TASK_STATES.has(state);
    return {
      kind: checking ? "subagent-wait" : "subagent-merge",
      agent: { action: checking ? "poll" : "merge", key: taskId, taskId },
    };
  }

  const label = fields.find((field) => field.key === "label")?.value;
  if (name === "spawn" || action === "create") {
    const taskId = extractSpawnedTaskId(event?.result);
    const task = fields.find((field) => field.key === "task")?.value.replace(/\s+/g, " ").trim();
    const preview = task && task.length > 36 ? `${task.slice(0, 35).trimEnd()}…` : task;
    return {
      kind: "subagent-fork",
      agent: {
        action: "fork",
        key: label || taskId || `subagent:${suffix}`,
        label: label || preview || "subagent",
        taskId,
        wait: name === "subagent" && (args.wait === true || args.wait === "true"),
      },
    };
  }
  const key = label || "subagent";
  if (action === "send") return { kind: "subagent-send", agent: { action, key } };
  if (action === "check") return { kind: "subagent-merge", agent: { action: "merge", key } };
  if (action === "cancel") {
    const taskId = text(args.task_id);
    return { kind, agent: { action, key: taskId || key, taskId } };
  }
  return { kind };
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
    const model = message.activityKind === "model";
    if (model || isReasoningOnlyAssistant(message)) {
      if (model && !message.content.trim()) return;
      const kind = model ? "model" : "reasoning";
      const streaming = model ? message.isStreaming : message.reasoningStreaming;
      steps.push({
        id: message.id,
        kind,
        startedAtMs: message.createdAt,
        status: active && streaming ? "running" : "done",
        payload: { type: kind, message },
      });
      return;
    }
    if (message.kind !== "trace") return;

    const fileEdits = (fileEditsByMessage.get(message.id) ?? []).filter((edit) => !isCancelledNoNetEdit(edit));
    const suppressFileTraces = fileEdits.length > 0 || Boolean(message.fileEdits?.length);
    const { entries, stateByLine, batchSizes } = matchTraces(message, suppressFileTraces);
    const msgActive = active && msgIndex === messages.length - 1;
    const visibleStatus = (status: GenericToolStatus) => status === "running" && !msgActive ? "done" : status;
    const webSearchByLine = webSearchRunsByTraceLine(message.toolEvents ?? []);
    const renderedWebKeys = new Set<string>();
    const addSearch = (run: WebSearchRunModel, startedAtMs: number, suffix: string, batchId?: string) => {
      steps.push({
        id: `${message.id}:ws:${run.key}${suffix}`,
        startedAtMs,
        batchId,
        kind: "web-search",
        status: visibleStatus(run.status),
        payload: { type: "web-search", run },
      });
    };

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const { event, line, key } = entry;
      const id = (type: string) => `${message.id}:${type}:${event?.call_id ?? i}`;
      const startedAtMs = event?.started_at_ms ?? message.createdAt;
      const isLast = msgActive && i === entries.length - 1;
      const trimmed = line.trim();
      const name = event ? toolEventName(event) : trimmed.split("(", 1)[0];
      const passiveId = event && passiveRunningCheckSessionId(event);
      if (event && passiveId && entries.length - i >= SESSION_CHECK_FOLD_THRESHOLD) {
        const checks = [event];
        for (let j = i + 1; j < entries.length; j++) {
          const next = entries[j].event;
          if (!next || passiveRunningCheckSessionId(next) !== passiveId) break;
          checks.push(next);
        }
        if (checks.length >= SESSION_CHECK_FOLD_THRESHOLD) {
          steps.push({
            id: id("checks"),
            startedAtMs,
            kind: "command-wait",
            status: "done",
            followsSessionId: passiveId,
            payload: { type: "exec-session-checks", events: checks },
          });
          i += checks.length - 1;
          continue;
        }
      }
      if ((event && name === "exec_session") || trimmed.startsWith("exec_session(")) {
        const session: ToolProgressEvent = event ?? {
          name: "exec_session",
          arguments: /^exec_session\((.*)\)$/.exec(trimmed)?.[1] ?? "",
          phase: isLast ? "start" : "unknown",
        };
        const terminal = session.phase === "error" || (session.phase === "end" && !passiveId);
        const running = active && phaseStatus(session.phase) === "running";
        steps.push({
          id: id("session"),
          startedAtMs,
          kind: terminal ? "command-merge" : "command-wait",
          status: isExecSessionError(session) ? "error" : running ? "running" : "done",
          followsSessionId: passiveSessionFollowupId(session),
          payload: { type: "exec-session", event: session },
        });
        continue;
      }

      const batch = event?.batch_id;
      const batchSize = batch ? batchSizes.get(batch) ?? 0 : 0;
      const batchId = batchSize >= 2 ? `${message.id}:${batch}` : undefined;
      const run = webSearchByLine.get(key);
      if (run) {
        renderedWebKeys.add(run.key);
        addSearch(run, startedAtMs, "", batchId);
        continue;
      }

      const base = { startedAtMs, batchId };
      const status = event ? visibleStatus(phaseStatus(event.phase)) : isLast ? "running" : "done";
      if (name.toLowerCase() === "clock") {
        const error = status === "error" ? toolProgressError(event?.error) : undefined;
        steps.push({
          ...base,
          id: id("clock"),
          kind: clockSleepSeconds(event) > 0 ? "tool" : "inspect",
          status: status === "done" && isClockInterrupted(event) ? "stopped" : status,
          payload: { type: "clock", event, status, error },
        });
        continue;
      }
      const cli = CLI_RUN_TOOL_NAMES.has(name);
      const rawArgs = event ? parseToolEventArgs(event) : parseInlineTraceArgs(trimmed, cli ? "cli" : "mcp");
      if (cli) {
        const args = record(rawArgs);
        const cliName = text(args.name) ?? "cli";
        steps.push({
          ...base,
          id: id("cli"),
          kind: "tool",
          status,
          payload: {
            type: "catalog-cli",
            name: cliName,
            args: Array.isArray(args.args) ? args.args.filter((arg): arg is string => typeof arg === "string") : [],
            json: args.json === true || args.json === "true",
            status,
            app: cliAppsByName.get(cliName.toLowerCase()),
          },
        });
        continue;
      }
      const mcp = resolveMcpCall(name, rawArgs);
      if (mcp) {
        steps.push({
          ...base,
          id: id("mcp"),
          kind: "tool",
          status,
          payload: { type: "catalog-mcp", ...mcp, status },
        });
        continue;
      }

      // Only generic tools and plain trace lines inherit state from another call on the same line.
      const state = event ?? stateByLine.get(key);
      const traceStatus = !event && state ? visibleStatus(phaseStatus(state.phase)) : status;
      const trace = parseGenericToolTrace(line);
      if (trace) {
        const suffix = i + 1 === entries.length ? "tail" : i + 1;
        const details = genericDetails(trace, entry, rawArgs, suffix, subagentTasks);
        const item: GenericToolRunItem = { trace, status: traceStatus };
        const unfold = batchId && batchSize <= 4;
        const previous = i > 0 && !unfold ? steps.at(-1) : undefined;
        if (
          details.groupKey
          && previous?.groupKey === details.groupKey
          && previous.batchId === batchId
          && previous.payload.type === "generic-group"
        ) {
          previous.payload.items.push(item);
          if (previous.status !== "error" && traceStatus !== "done") previous.status = traceStatus;
        } else {
          steps.push({
            ...base,
            ...details,
            id: id(`generic:${trace.groupKey}`),
            status: traceStatus,
            payload: { type: "generic-group", items: [item] },
          });
        }
        continue;
      }

      const error = traceStatus === "error" ? toolProgressError(state?.error) : undefined;

      const shell = SHELL_TOOL_NAMES.has(name.toLowerCase());
      const sessionId = name === "exec" && event?.phase === "end" ? sessionIdFromExecResult(event.result) : undefined;
      steps.push({
        ...base,
        id: id("trace"),
        kind: shell ? "command" : /fetch|read|open/i.test(name) ? "inspect" : "tool",
        status: traceStatus,
        spawn: sessionId && event ? { sessionId, command: execEventCommand(event) } : undefined,
        payload: { type: "trace-line", line, status: traceStatus, error, result: state?.result },
      });
    }

    for (const run of webSearchByLine.values()) {
      if (!renderedWebKeys.has(run.key)) addSearch(run, message.createdAt, ":event");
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

function collapseAdjacentSessions(raw: RawStep[]) {
  const last = new Map<string, RawStep>();
  for (const step of raw) {
    if (step.followsSessionId) last.set(step.followsSessionId, step);
  }
  const steps: RawStep[] = [];
  for (let i = 0; i < raw.length; i++) {
    const step = raw[i];
    const next = raw[i + 1];
    if (step.spawn && next?.payload.type === "exec-session" && last.get(step.spawn.sessionId) === next) {
      steps.push({
        id: step.id,
        startedAtMs: step.startedAtMs,
        kind: "command",
        status: next.status,
        payload: { ...next.payload, commandOverride: step.spawn.command },
      });
      i++;
    } else {
      steps.push(step);
    }
  }
  return steps;
}

interface ActiveBranch {
  key: string;
  lane: number;
  color: BranchColorToken;
  fromRow: number;
  command?: string;
  label?: string;
  taskId?: string;
}

function placeOnLane(row: TrajectoryRow, lane: number, color: BranchColorToken) {
  row.lane = lane;
  row.branchColor = color;
}

function labelAgent(row: TrajectoryRow, label: string, taskId?: string) {
  row.subagentLabel = label;
  if (taskId) row.subagentTaskId = taskId;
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
  const steps = collapseAdjacentSessions(raw);
  const lastSessionFollowup = new Map<string, number>();
  const lastAgentFollowup = new Map<string, number>();
  steps.forEach(({ followsSessionId, agent }, index) => {
    if (followsSessionId) lastSessionFollowup.set(followsSessionId, index);
    if (agent && agent.action !== "fork" && agent.action !== "send") {
      lastAgentFollowup.set(agent.key, index);
    }
  });

  const rows: TrajectoryRow[] = [];
  const branches: TrajectoryBranchEdge[] = [];
  const activeBranches = new Map<string, ActiveBranch>();
  const mergedAgentIds = new Set<string>();
  const usedLanes = new Set<number>();
  const stopped = !active && outcome === "stopped";
  let maxLane = 0;
  let colorCursor = 0;
  let commands = 0;
  let inspects = 0;
  let other = 0;

  const makeRow = ({ id, kind, status, payload }: RawStep): TrajectoryRow => ({
    id,
    index: rows.length,
    kind,
    lane: 0,
    status,
    payload,
  });

  // Followups on existing branches are not new commands or inspections.
  const addAction = (row: TrajectoryRow) => {
    if (row.kind.startsWith("command")) commands++;
    else if (row.kind === "inspect" || row.kind === "web-search") inspects++;
    else if (row.kind === "tool" || row.kind === "subagent-fork") other++;
    rows.push(row);
  };

  const allocateLane = (inherited = false) => {
    // Inherited branches start above the first row, so cannot reuse even a released lane.
    let lane = inherited ? maxLane + 1 : 1;
    while (usedLanes.has(lane)) lane++;
    usedLanes.add(lane);
    maxLane = Math.max(maxLane, lane);
    const color = BRANCH_COLORS[colorCursor++ % BRANCH_COLORS.length];
    return { lane, color };
  };

  const openBranch = (row: TrajectoryRow, branch: ActiveBranch) => {
    activeBranches.set(branch.key, branch);
    placeOnLane(row, branch.lane, branch.color);
    if (branch.label) labelAgent(row, branch.label, branch.taskId);
  };

  const finishBranch = (
    branch: ActiveBranch,
    end: Pick<TrajectoryBranchEdge, "toRow" | "outcome" | "color" | "joinAfterRow">,
    id = `${branch.key}:from-${branch.fromRow}`,
  ) => {
    activeBranches.delete(branch.key);
    usedLanes.delete(branch.lane);
    branches.push({ id, lane: branch.lane, kind: "async", fromRow: branch.fromRow, ...end });
  };

  const mergeBranch = (row: TrajectoryRow, branch: ActiveBranch, id?: string) => {
    const failed = row.status === "error";
    row.mergeColor = failed ? "error" : branch.color;
    if (failed && branch.fromRow >= 0) rows[branch.fromRow].branchColor = "error";
    finishBranch(branch, {
      color: row.mergeColor,
      toRow: row.index,
      outcome: failed ? "error" : "merged",
    }, id);
  };

  const findAgentBranch = ({ action, key, taskId }: AgentLink) => {
    const candidate = action === "candidate";
    const exact = !candidate && activeBranches.get(`subagent:${key}`);
    if (exact) return exact;
    let only: ActiveBranch | undefined;
    let count = 0;
    for (const branch of activeBranches.values()) {
      if (!branch.label) continue;
      if (branch.taskId && (branch.taskId === taskId || branch.taskId === key)) return branch;
      only = branch;
      count++;
    }
    if (!candidate && count === 1 && (!taskId || !only?.taskId)) return only;
  };

  const mergeCompletedAgents = (index: number) => {
    if (!subagentTasks) return;
    const next = steps[index];
    for (const branch of activeBranches.values()) {
      if (!branch.taskId) continue;
      const task = subagentTasks.get(branch.taskId);
      if (!task || ACTIVE_SUBAGENT_TASK_STATES.has(task.state)) continue;
      if (next && (task.completed_at === null || task.completed_at * 1000 > next.startedAtMs)) continue;
      if ((lastAgentFollowup.get(branch.taskId) ?? -1) >= index) continue;
      if (branch.label && (lastAgentFollowup.get(branch.label) ?? -1) >= index) continue;
      const cancelled = task.state === "cancelled" || task.state === "interrupted";
      const failed = task.state === "error" || task.state === "incomplete";
      finishBranch(branch, {
        color: cancelled ? "stopped" : failed ? "error" : branch.color,
        toRow: rows.length - 1,
        joinAfterRow: rows.length - 1,
        outcome: failed ? "error" : "merged",
      });
    }
  };

  const batchMode = ({ agent, batchId, spawn, followsSessionId }: RawStep) => {
    if (agent?.action === "fork") return agent.wait ? "wait" : undefined;
    if (!batchId || spawn || followsSessionId) return;
    if (agent?.action === "merge" || agent?.action === "poll") return;
    if (agent?.action === "candidate" && findAgentBranch(agent)) return;
    return "parallel";
  };

  const emitBatch = (start: number, end: number, wait: boolean) => {
    const firstRow = rows.length;
    const lastRow = firstRow + end - start - 1;
    const lanes: number[] = [];
    for (let i = start; i < end; i++) {
      const step = steps[i];
      const row = makeRow(step);
      // Ordinary batches keep the first action on the main line. Waited forks all branch.
      const offset = i - start - (wait ? 0 : 1);
      if (offset < 0) {
        addAction(row);
        continue;
      }
      const slot = offset < 3 ? allocateLane() : undefined;
      if (slot) lanes.push(slot.lane);
      const lane = slot?.lane ?? lanes[lanes.length - 1];
      const color = slot?.color ?? BRANCH_COLORS[offset % BRANCH_COLORS.length];
      const running = active && step.status === "running";
      const interrupted = stopped && step.status === "running";
      const failed = step.status === "error";
      const edgeColor = failed ? "error" : interrupted ? "stopped" : color;
      placeOnLane(row, lane, edgeColor);
      if (step.agent?.action === "fork") {
        labelAgent(row, step.agent.label, step.agent.taskId);
        if (interrupted) row.status = "stopped";
      }
      addAction(row);
      branches.push({
        id: wait ? `subagent-wait:${step.agent?.key}:from-${row.index}` : `parallel:${step.batchId}:${step.id}`,
        lane,
        color: edgeColor,
        kind: "parallel",
        fromRow: row.index,
        forkAtRow: wait ? row.index : firstRow,
        toRow: running || (wait && interrupted) ? null : lastRow,
        joinAfterRow: lastRow,
        outcome: failed ? "error" : running ? "open" : interrupted ? "stopped" : "merged",
      });
    }
    for (const lane of lanes) usedLanes.delete(lane);
  };

  const emitAgent = (row: TrajectoryRow, agent: AgentLink, index: number) => {
    const { key, taskId } = agent;
    const branchKey = `subagent:${key}`;
    if (agent.action === "fork") {
      openBranch(row, {
        ...allocateLane(),
        key: branchKey,
        fromRow: row.index,
        label: agent.label,
        taskId,
      });
      addAction(row);
      return;
    }

    const match = findAgentBranch(agent);
    if (agent.action === "send" || agent.action === "cancel") {
      if (!match) {
        addAction(row);
        return;
      }
      row.subagentLabel = match.label;
      if (agent.action === "cancel") {
        finishBranch(match, { color: "stopped", toRow: null, outcome: "stopped" });
        placeOnLane(row, match.lane, "stopped");
        row.status = "stopped";
      } else {
        const failed = row.status === "error";
        const color = failed ? "error" : match.color;
        branches.push({
          id: `${match.key}:sync-${row.id}`,
          lane: match.lane,
          color,
          kind: "sync-to-branch",
          fromRow: row.index,
          toRow: row.index,
          outcome: failed ? "error" : "merged",
        });
        placeOnLane(row, match.lane, color);
        row.mergeColor = color;
      }
      other++;
      rows.push(row);
      return;
    }
    if (!match && agent.action === "candidate") {
      addAction(row);
      return;
    }

    labelAgent(row, match?.label ?? key, match?.taskId ?? taskId);
    if (!match && (mergedAgentIds.has(key) || mergedAgentIds.has(branchKey))) {
      row.kind = "subagent-wait";
    } else if (agent.action === "poll") {
      if (lastAgentFollowup.get(key) !== index) return;
      if (match) {
        placeOnLane(row, match.lane, match.color);
      } else {
        openBranch(row, { ...allocateLane(true), key: branchKey, fromRow: -1, label: key, taskId });
      }
    } else {
      row.kind = "subagent-merge";
      mergedAgentIds.add(key);
      if (match) {
        mergedAgentIds.add(match.key);
        if (match.taskId) mergedAgentIds.add(match.taskId);
        mergeBranch(row, match);
      } else {
        const inherited = { ...allocateLane(true), key: branchKey, fromRow: -1 };
        mergeBranch(row, inherited, `subagent-inherited:${row.id}`);
      }
    }
    rows.push(row);
  };

  for (let i = 0; i < steps.length; i++) {
    mergeCompletedAgents(i);
    const step = steps[i];
    const { spawn, followsSessionId, agent } = step;
    const mode = batchMode(step);
    if (mode) {
      let end = i + 1;
      while (step.batchId && steps[end]?.batchId === step.batchId && batchMode(steps[end]) === mode) end++;
      if (mode === "wait" || end > i + 1) {
        emitBatch(i, end, mode === "wait");
        i = end - 1;
        continue;
      }
    }

    const row = makeRow(step);
    if (spawn && (lastSessionFollowup.has(spawn.sessionId) || active || stopped)) {
      openBranch(row, {
        ...allocateLane(),
        key: `session:${spawn.sessionId}`,
        fromRow: row.index,
        command: spawn.command,
      });
    } else if (followsSessionId) {
      const branch = activeBranches.get(`session:${followsSessionId}`);
      if (branch) {
        if (row.kind === "command-merge") {
          mergeBranch(row, branch);
        } else {
          if (lastSessionFollowup.get(followsSessionId) !== i) continue;
          placeOnLane(row, branch.lane, branch.color);
        }
        if (row.payload.type === "exec-session") row.payload = { ...row.payload, commandOverride: branch.command };
        rows.push(row);
        continue;
      }
      if (row.kind === "command-wait" && row.status === "running") {
        openBranch(row, { ...allocateLane(), key: `orphan:${row.id}`, fromRow: -1 });
      }
    } else if (agent) {
      emitAgent(row, agent, i);
      continue;
    }
    addAction(row);
  }

  mergeCompletedAgents(steps.length);
  for (const branch of activeBranches.values()) {
    if (stopped && branch.fromRow >= 0) rows[branch.fromRow].branchColor = "stopped";
    finishBranch(branch, {
      color: stopped ? "stopped" : branch.color,
      toRow: null,
      outcome: active ? "open" : stopped ? "stopped" : "merged",
    });
  }

  const allEdits = [...fileEditsByMessage.values()].flat().filter((edit) => !isCancelledNoNetEdit(edit));
  const subagentLabels = new Set<string>();
  let unnamedSubagents = 0;
  for (const row of rows) {
    if (!row.kind.startsWith("subagent-")) continue;
    if (row.subagentLabel) subagentLabels.add(row.subagentLabel);
    else if (row.kind === "subagent-fork") unnamedSubagents++;
  }
  return {
    rows,
    branches,
    maxLane,
    hasBranches: branches.length > 0,
    hasLeadingParallel: branches.some((b) => b.kind === "parallel" && b.forkAtRow === 0),
    hasTrailingParallel: branches.some((b) => b.kind === "parallel" && b.joinAfterRow === rows.length - 1),
    stats: {
      commands,
      inspects,
      subagents: subagentLabels.size + unnamedSubagents,
      edits: allEdits.length,
      totalAdded: allEdits.reduce((sum, edit) => sum + (edit.added || 0), 0),
      totalDeleted: allEdits.reduce((sum, edit) => sum + (edit.deleted || 0), 0),
      other,
    },
  };
}

export function describeLiveTrajectoryActivity(
  graph: TrajectoryGraph,
  mcpPresetsByName: Map<string, McpServer>,
  t: TFunction,
): { label: string; mcpServer?: string } {
  const runningRows = graph.rows.filter((row) => row.status === "running");
  const runningLanes = new Set(runningRows.map((row) => row.lane));
  const openAsync = graph.branches.filter((b) => b.kind === "async" && b.outcome === "open");
  const parallel = graph.branches.some((b) => b.kind === "parallel" && b.outcome === "open");
  if (parallel || runningRows.length + openAsync.filter((b) => !runningLanes.has(b.lane)).length >= 2) {
    return { label: t("message.activityLive.parallel", { defaultValue: "Running in parallel" }) };
  }
  const openBranchRow = openAsync.length === 1 && openAsync[0].fromRow >= 0 ? graph.rows[openAsync[0].fromRow] : undefined;
  const focus = runningRows.at(-1) ?? openBranchRow ?? graph.rows.at(-1);
  if (focus?.payload.type === "catalog-mcp") {
    const { displayName, serverName } = splitMcpToolName(focus.payload.toolName, mcpPresetsByName);
    return { label: t("message.activityLive.mcp", { name: displayName, defaultValue: "Calling {{name}}" }), mcpServer: serverName };
  }
  return { label: liveActivityLabel(focus, t) };
}

function liveActivityLabel(focus: TrajectoryRow | undefined, t: TFunction): string {
  if (!focus || focus.kind === "reasoning") return t("message.activityLive.thinking", { defaultValue: "Thinking" });
  if (focus.kind === "file-edit") return t("message.activityLive.editing", { defaultValue: "Editing" });
  if (focus.kind.startsWith("command")) return t("message.activityLive.command", { defaultValue: "Running command" });
  if (focus.kind === "web-search") return t("message.activityLive.webSearch", { defaultValue: "Searching web" });
  if (focus.kind.startsWith("subagent-")) return t("message.activityLive.subagent", { defaultValue: "Running subtask" });
  if (focus.payload.type === "clock") {
    return clockSleepSeconds(focus.payload.event) > 0
      ? t("message.activityLive.waiting", { defaultValue: "Waiting" })
      : t("message.agentActivity.checkingCurrentTime", { defaultValue: "Checking time" });
  }
  if (focus.payload.type === "catalog-cli") {
    const displayName = focus.payload.app?.display_name || formatBrandName(focus.payload.name);
    return t("message.activityLive.cli", { name: displayName, defaultValue: "Running {{name}}" });
  }
  if (focus.payload.type === "generic-group") {
    const first = focus.payload.items[0]?.trace;
    if (first?.name === "generate_image") return t("message.activityLive.image", { defaultValue: "Generating image" });
    const inspection = first && inspectionType(first);
    if (inspection === "reading") return t("message.activityLive.reading", { defaultValue: "Reading" });
    if (inspection === "searching") return t("message.activityLive.searching", { defaultValue: "Searching" });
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
