import { toMediaAttachment } from "@/lib/media";
import { ThreadProjectionIndex } from "./thread-projection-index";
import {
  mergeToolProgressEvents,
  mergeToolProgressTraceLines,
  normalizeToolProgressEvents,
  toolTraceLinesFromEvents,
} from "@/lib/tool-traces";
import type {
  ThreadProjectionEvent,
  ToolProgressEvent,
  UIFileEdit,
  UIMessage,
  UIModelRequestSnapshot,
  UITurnPhase,
} from "@/lib/types";

export type { ThreadProjectionEvent } from "@/lib/types";

export type UIMessageTurnFields = Pick<UIMessage, "turnId" | "turnPhase" | "turnSeq">;

const FILE_EDIT_TOOL_NAMES = new Set(["write_file", "edit_file", "apply_patch"]);

export interface ThreadProjectionState {
  messages: UIMessage[];
  modelRequests: ReadonlyMap<string, UIModelRequestSnapshot>;
  activeAssistantId: string | null;
  closedAssistantIds: Set<string>;
  /** Completed wire identities also fence late deltas for textless ends. */
  closedAnswerStreamIds: Set<string>;
  mergeReasoning: boolean;
  activitySegmentId: string | null;
  fileEditSegmentId: string | null;
  activitySegmentCounter: number;
  closedTurnIds: Set<string>;
  turnAliases: Map<string, string>;
}

export interface ThreadProjectionEffects {
  /** Content targets, including cleaned trace rows removed by this event. */
  bodyWrites: Set<string>;
  /** Absorbed/replaced rows; an absorbed ID can also remain a body target. */
  consumed: Set<string>;
}

export interface ThreadProjectionOptions {
  createId: () => string;
  now: number;
  persisted?: boolean;
  sideChannel?: boolean;
  /** First sequence of a coalesced batch; event.turn_seq is its last contribution. */
  startSeq?: number;
  effects?: ThreadProjectionEffects;
  index?: ThreadProjectionIndex;
  /** Scratch replay owns these collections and does not expose intermediate states. */
  mutableCollections?: boolean;
}

export function turnFieldsFromEvent(
  ev: { turn_id?: string; turn_phase?: UITurnPhase; turn_seq?: number },
  fallbackPhase?: UITurnPhase,
): UIMessageTurnFields {
  const fields: UIMessageTurnFields = {};
  if (typeof ev.turn_id === "string" && ev.turn_id.length > 0) {
    fields.turnId = ev.turn_id;
  }
  const phase = ev.turn_phase ?? fallbackPhase;
  if (phase) fields.turnPhase = phase;
  if (typeof ev.turn_seq === "number" && Number.isFinite(ev.turn_seq)) {
    fields.turnSeq = ev.turn_seq;
  }
  return fields;
}

function matchesTurn(message: UIMessage, turn: UIMessageTurnFields): boolean {
  return !turn.turnId || !message.turnId || message.turnId === turn.turnId;
}

function entryChannelFields(event: ThreadProjectionEvent): Pick<UIMessage, "entryChannel"> {
  const label = typeof event.entry_channel === "string" ? event.entry_channel.trim() : "";
  return label ? { entryChannel: label } : {};
}

function positionedTurnFields(
  target: UIMessage | undefined,
  turn: UIMessageTurnFields,
  options: ThreadProjectionOptions,
): UIMessageTurnFields & Pick<UIMessage, "projectionStartSeq"> {
  const start = target?.projectionStartSeq ?? target?.turnSeq ?? options.startSeq ?? turn.turnSeq;
  return { ...turn, ...(start !== undefined ? { projectionStartSeq: start } : {}) };
}

/** Find a still-open streamed assistant turn. Closed stream segments stay visible
 * as streaming until ``turn_end`` for visual continuity, but they must not
 * receive later delta segments. */
function findStreamingAssistantIndex(
  prev: UIMessage[],
  closedStreamIds: ReadonlySet<string>,
  turn: UIMessageTurnFields = {},
  streamId?: string,
  lookup?: ThreadProjectionIndex,
): number | null {
  if (streamId && lookup) {
    let target: number | null = null;
    for (const index of lookup.answer("")) {
      const row = prev[index];
      if (index > lookup.lastUser && row.kind !== "trace" && row.isStreaming
        && !closedStreamIds.has(row.id) && matchesTurn(row, turn)
        && (target === null || index > target)) target = index;
    }
    return target;
  }
  for (let i = prev.length - 1; i >= 0; i -= 1) {
    const m = prev[i];
    if (m.kind === "trace") continue;
    if (
      m.role === "assistant"
      && m.isStreaming
      && !closedStreamIds.has(m.id)
      && (!streamId || !m.streamId || m.streamId === streamId)
      && matchesTurn(m, turn)
    ) return i;
    if (m.role === "user") break;
  }
  return null;
}

function findActiveAssistantPlaceholderIndex(
  prev: UIMessage[],
  turn: UIMessageTurnFields = {},
): number | null {
  const last = prev[prev.length - 1];
  if (!last) return null;
  if (last.role !== "assistant" || last.kind === "trace") return null;
  if (last.content.length > 0) return null;
  if (!last.isStreaming) return null;
  if (!matchesTurn(last, turn)) return null;
  return prev.length - 1;
}

function replaceMessageAt(
  prev: UIMessage[],
  index: number,
  message: UIMessage,
): UIMessage[] {
  const next = prev.slice();
  next[index] = message;
  return next;
}

/** Close the active reasoning stream segment. ``now`` is supplied by the caller
 * so the projection remains deterministic for replay and fixture tests. */
function closeReasoningStream(prev: UIMessage[], now?: number, turn: UIMessageTurnFields = {}, streamId?: string): UIMessage[] {
  const identifiedIndex = streamId ? prev.findIndex((message) => (
    message.reasoningStreamId === streamId && matchesTurn(message, turn)
  )) : -1;
  for (let i = prev.length - 1; i >= 0; i -= 1) {
    if (identifiedIndex >= 0 && i !== identifiedIndex) continue;
    const candidate = prev[i];
    if (!candidate.reasoningStreaming || !matchesTurn(candidate, turn)
      || (streamId && candidate.reasoningStreamId && streamId !== candidate.reasoningStreamId)) continue;
    const latencyMs =
      now !== undefined
      && candidate.latencyMs === undefined
      && Number.isFinite(candidate.createdAt)
      && candidate.createdAt > 1_000_000_000_000
        ? Math.max(0, Math.round(now - candidate.createdAt))
        : candidate.latencyMs;
    const merged: UIMessage = {
      ...candidate,
      reasoningStreaming: false,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
    };
    return [...prev.slice(0, i), merged, ...prev.slice(i + 1)];
  }
  return prev;
}

function isReasoningOnlyPlaceholder(message: UIMessage): boolean {
  return (
    message.role === "assistant"
    && message.kind !== "trace"
    && message.content.trim().length === 0
    && !!message.reasoning
    && !message.reasoningStreaming
    && !message.media?.length
  );
}

function stampLastAssistantCompletion(
  prev: UIMessage[],
  completion: Pick<
    UIMessage,
    "latencyMs" | "completedAt" | "usage" | "roundUsages" | "contextWindowTokens"
  >,
  turnId?: string,
): UIMessage[] {
  for (let i = prev.length - 1; i >= 0; i -= 1) {
    const m = prev[i];
    if (
      m.role === "assistant"
      && m.kind !== "trace"
      && (!turnId || !m.turnId || m.turnId === turnId)
    ) {
      const merged: UIMessage = { ...m, ...completion, isStreaming: false };
      return [...prev.slice(0, i), merged, ...prev.slice(i + 1)];
    }
  }
  return prev;
}

function fileEditKey(edit: Pick<UIFileEdit, "call_id" | "tool" | "path">): string {
  if (edit.call_id && edit.path) return `${edit.call_id}|${edit.tool}|${edit.path}`;
  if (edit.call_id) return `${edit.call_id}|${edit.tool}`;
  return `${edit.tool}|${edit.path}`;
}

function fileEditToolEventKey(
  edit: Pick<UIFileEdit, "call_id" | "tool" | "path">,
): string {
  if (edit.call_id) return `${edit.call_id}|${edit.tool}`;
  return fileEditKey(edit);
}

function toolEventFileEditKey(event: ToolProgressEvent): string | null {
  const fn = (event as { function?: { name?: unknown } }).function;
  const name = typeof event.name === "string"
    ? event.name
    : typeof fn?.name === "string"
      ? fn.name
      : "";
  const callId = typeof event.call_id === "string" ? event.call_id : "";
  if (!name || !callId || !FILE_EDIT_TOOL_NAMES.has(name)) return null;
  return `${callId}|${name}`;
}

function hasFileEditForToolEvent(messages: UIMessage[], event: ToolProgressEvent): boolean {
  const key = toolEventFileEditKey(event);
  if (!key) return false;
  return messages.some((message) =>
    message.fileEdits?.some((edit) => fileEditToolEventKey(edit) === key),
  );
}

function filterCoveredFileEditToolEvents(
  messages: UIMessage[],
  events: ToolProgressEvent[],
): ToolProgressEvent[] {
  if (events.length === 0) return events;
  return events.filter((event) => !hasFileEditForToolEvent(messages, event));
}

function stripCoveredFileEditToolHints(message: UIMessage, edits: UIFileEdit[]): UIMessage {
  const incomingKeys = new Set(edits.map(fileEditToolEventKey));
  const events = message.toolEvents ?? [];
  if (!events.length || incomingKeys.size === 0) return message;

  const removedTraceLines = new Set<string>();
  const keptEvents: ToolProgressEvent[] = [];
  let changed = false;
  for (const event of events) {
    const key = toolEventFileEditKey(event);
    if (key && incomingKeys.has(key)) {
      changed = true;
      for (const line of toolTraceLinesFromEvents([event])) {
        removedTraceLines.add(line);
      }
      continue;
    }
    keptEvents.push(event);
  }
  if (!changed) return message;

  const previousTraces = message.traces?.length
    ? message.traces
    : message.content
      ? [message.content]
      : [];
  const nextTraces = previousTraces.filter((line) => !removedTraceLines.has(line));
  return {
    ...message,
    traces: nextTraces,
    content: nextTraces[nextTraces.length - 1] ?? "",
    toolEvents: keptEvents.length ? keptEvents : undefined,
  };
}

function traceMessageIsEmpty(message: UIMessage): boolean {
  const traces = message.traces;
  const hasTrace = traces?.length
    ? traces.some((line) => line.trim().length > 0)
    : (message.content ?? "").trim().length > 0;
  return (
    message.kind === "trace"
    && !hasTrace
    && !message.toolEvents?.length
    && !message.fileEdits?.length
    && !message.media?.length
  );
}

function stripCoveredFileEditToolHintsFromMessages(
  messages: UIMessage[],
  edits: UIFileEdit[],
  turn: UIMessageTurnFields,
  effects?: ThreadProjectionEffects,
): UIMessage[] {
  if (edits.length === 0) return messages;
  let next = messages;
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const candidate = next[i];
    if (candidate.role === "user") break;
    if (candidate.kind !== "trace") continue;
    if (!matchesTurn(candidate, turn)) continue;
    const cleaned = stripCoveredFileEditToolHints(candidate, edits);
    if (cleaned === candidate) continue;
    effects?.bodyWrites.add(candidate.id);
    if (next === messages) next = [...messages];
    if (traceMessageIsEmpty(cleaned)) {
      effects?.consumed.add(candidate.id);
      next.splice(i, 1);
    } else {
      next[i] = cleaned;
    }
  }
  return next;
}

function normalizeFileEdit(edit: UIFileEdit): UIFileEdit | null {
  if (!edit || !edit.tool || (!edit.path && !edit.pending)) return null;
  const inferredStatus =
    edit.phase === "error"
      ? "error"
      : edit.phase === "end"
        ? "done"
        : "editing";
  const normalized: UIFileEdit = {
    ...edit,
    call_id: edit.call_id || `${edit.tool}:${edit.path}`,
    added: Number.isFinite(edit.added) ? Math.max(0, Math.round(edit.added)) : 0,
    deleted: Number.isFinite(edit.deleted) ? Math.max(0, Math.round(edit.deleted)) : 0,
    status: edit.status === "error" || edit.status === "done" || edit.status === "editing"
      ? edit.status
      : inferredStatus,
  };
  if (edit.pending && !edit.path) normalized.pending = true;
  return normalized;
}

function mergeFileEdits(
  existing: UIFileEdit[] | undefined,
  incoming: UIFileEdit[],
): UIFileEdit[] {
  const next = [...(existing ?? [])];
  const indexByKey = new Map(next.map((edit, index) => [fileEditKey(edit), index]));
  for (const raw of incoming) {
    const edit = normalizeFileEdit(raw);
    if (!edit) continue;
    const key = fileEditKey(edit);
    let existingIndex = indexByKey.get(key);
    if (existingIndex === undefined && edit.path) {
      const eventKey = fileEditToolEventKey(edit);
      const pendingIndex = next.findIndex((existing) =>
        !existing.path && existing.pending && fileEditToolEventKey(existing) === eventKey,
      );
      if (pendingIndex >= 0) existingIndex = pendingIndex;
    }
    if (existingIndex === undefined) {
      indexByKey.set(key, next.length);
      next.push(edit);
      continue;
    }
    const merged = { ...next[existingIndex], ...edit };
    if (edit.path && !edit.pending) delete merged.pending;
    next[existingIndex] = merged;
    indexByKey.set(key, existingIndex);
  }
  return next;
}

function findFileEditTraceIndex(
  prev: UIMessage[],
  segmentId: string | null,
  incoming: UIFileEdit[],
): number | null {
  const incomingKeys = new Set(incoming.map(fileEditKey));
  const incomingToolEventKeys = new Set(incoming.map(fileEditToolEventKey));
  for (let i = prev.length - 1; i >= 0; i -= 1) {
    const candidate = prev[i];
    if (candidate.role === "user") break;
    if (candidate.kind !== "trace") continue;
    if (segmentId && candidate.activitySegmentId === segmentId) return i;
    for (const existing of candidate.fileEdits ?? []) {
      if (
        incomingKeys.has(fileEditKey(existing))
        || (
          !existing.path
          && existing.pending
          && incomingToolEventKeys.has(fileEditToolEventKey(existing))
        )
      ) return i;
    }
  }
  return null;
}

export function finalizeStreamedTurn(
  prev: UIMessage[],
  turn: UIMessageTurnFields = {},
): UIMessage[] {
  return prev.map((m) =>
    m.isStreaming && matchesTurn(m, turn)
      ? { ...m, isStreaming: false, reasoningStreaming: false }
      : m,
  );
}

export function createThreadProjectionState(
  messages: UIMessage[] = [],
): ThreadProjectionState {
  return {
    messages,
    modelRequests: new Map(),
    activeAssistantId: null,
    closedAssistantIds: new Set(),
    closedAnswerStreamIds: new Set(),
    mergeReasoning: false,
    activitySegmentId: null,
    fileEditSegmentId: null,
    activitySegmentCounter: 0,
    closedTurnIds: new Set(),
    turnAliases: new Map(),
  };
}

export function resetThreadProjectionCursor(
  state: ThreadProjectionState,
  messages: UIMessage[] = state.messages,
): ThreadProjectionState {
  return {
    ...createThreadProjectionState(messages),
    modelRequests: state.modelRequests,
    activitySegmentCounter: state.activitySegmentCounter,
    closedTurnIds: new Set(state.closedTurnIds),
    turnAliases: new Map(state.turnAliases),
  };
}

export function clearThreadProjectionActivity(
  state: ThreadProjectionState,
): ThreadProjectionState {
  return {
    ...state,
    activitySegmentId: null,
    fileEditSegmentId: null,
  };
}

export function closeThreadProjectionAnswer(
  state: ThreadProjectionState,
  mutableCollections = false,
): ThreadProjectionState {
  if (!state.activeAssistantId) return state;
  const closedAssistantIds = mutableCollections ? state.closedAssistantIds : new Set(state.closedAssistantIds);
  closedAssistantIds.add(state.activeAssistantId);
  return {
    ...state,
    activeAssistantId: null,
    closedAssistantIds,
    mergeReasoning: false,
  };
}

function projectionCreatedAt(event: ThreadProjectionEvent, options: ThreadProjectionOptions): number {
  return typeof event.created_at_ms === "number" && Number.isFinite(event.created_at_ms) && event.created_at_ms >= 0
    ? event.created_at_ms
    : options.persisted ? 0 : options.now;
}

function projectionMessageId(
  event: ThreadProjectionEvent,
  options: ThreadProjectionOptions,
): string {
  return typeof event.projection_id === "string" && event.projection_id.length > 0
    ? event.projection_id
    : options.createId();
}

function turnFieldsForProjection(
  state: ThreadProjectionState,
  event: ThreadProjectionEvent,
  fallbackPhase?: UITurnPhase,
): UIMessageTurnFields {
  const fields = turnFieldsFromEvent(event, fallbackPhase);
  const rawTurnId = fields.turnId;
  if (!rawTurnId || !state.closedTurnIds.has(rawTurnId)) return fields;
  let alias = state.turnAliases.get(rawTurnId);
  if (!alias) {
    const suffix = event.projection_id || event.created_at_ms || state.messages.length;
    alias = `${rawTurnId}:replay:${suffix}`;
    state.turnAliases = new Map(state.turnAliases).set(rawTurnId, alias);
  }
  return { ...fields, turnId: alias };
}

function ensureProjectionActivitySegment(state: ThreadProjectionState): string {
  if (state.activitySegmentId) return state.activitySegmentId;
  state.activitySegmentCounter += 1;
  state.activitySegmentId = `activity-${state.activitySegmentCounter}`;
  return state.activitySegmentId;
}

function detachedProjectionActivitySegment(state: ThreadProjectionState): string {
  state.activitySegmentCounter += 1;
  return `activity-${state.activitySegmentCounter}`;
}

function activeAssistantIndex(
  state: ThreadProjectionState,
  turn: UIMessageTurnFields,
  lookup?: ThreadProjectionIndex,
): number | null {
  if (!state.activeAssistantId) return null;
  const index = lookup ? lookup.position(state.activeAssistantId) ?? -1
    : state.messages.findIndex((message) => message.id === state.activeAssistantId);
  if (index < 0) {
    state.activeAssistantId = null;
    state.mergeReasoning = false;
    return null;
  }
  const message = state.messages[index];
  if (
    message.role !== "assistant"
    || message.kind === "trace"
    || !message.isStreaming
    || !matchesTurn(message, turn)
  ) {
    state.activeAssistantId = null;
    state.mergeReasoning = false;
    return null;
  }
  return index;
}

function answerStreamKey(turn: UIMessageTurnFields, streamId?: string): string | undefined {
  return streamId ? JSON.stringify([turn.turnId ?? "", streamId]) : undefined;
}

function answerStreamIndex(
  state: ThreadProjectionState,
  turn: UIMessageTurnFields,
  streamId?: string,
  lookup?: ThreadProjectionIndex,
): number | null {
  if (streamId && lookup) {
    let target: number | null = null;
    for (const index of lookup.answer(streamId)) {
      if (matchesTurn(state.messages[index], turn) && (target === null || index > target)) target = index;
    }
    if (target !== null) return target;
  } else if (streamId) {
    for (let index = state.messages.length - 1; index >= 0; index--) {
      const message = state.messages[index];
      if (message.role === "assistant" && message.streamId === streamId && matchesTurn(message, turn)) return index;
    }
  }
  const active = activeAssistantIndex(state, turn, lookup);
  if (active !== null && (!streamId || !state.messages[active].streamId || state.messages[active].streamId === streamId)) {
    return active;
  }
  const placeholder = findActiveAssistantPlaceholderIndex(state.messages, turn);
  if (placeholder !== null && (!streamId || !state.messages[placeholder].streamId || state.messages[placeholder].streamId === streamId)) {
    return placeholder;
  }
  return findStreamingAssistantIndex(state.messages, state.closedAssistantIds, turn, streamId, lookup);
}

function appendAnswerText(
  state: ThreadProjectionState,
  event: Extract<ThreadProjectionEvent, { event: "delta" }>,
  options: ThreadProjectionOptions,
): void {
  const turn = turnFieldsForProjection(state, event, "answer");
  const streamKey = answerStreamKey(turn, event.stream_id);
  if (streamKey && state.closedAnswerStreamIds.has(streamKey)) return;
  let targetIndex = answerStreamIndex(state, turn, event.stream_id, options.index);
  if (targetIndex !== null && state.closedAssistantIds.has(state.messages[targetIndex].id)) targetIndex = null;
  if (targetIndex === null) {
    Object.assign(state, closeThreadProjectionAnswer(state, options.mutableCollections));
    const id = projectionMessageId(event, options);
    state.messages = [
      ...state.messages,
      {
        id,
        role: "assistant",
        content: "",
        isStreaming: true,
        createdAt: projectionCreatedAt(event, options),
      },
    ];
    targetIndex = state.messages.length - 1;
  }
  const target = state.messages[targetIndex];
  const merged: UIMessage = {
    ...target,
    content: target.content + event.text,
    isStreaming: true,
    ...entryChannelFields(event),
    ...positionedTurnFields(target, turn, options),
    ...(event.stream_id ? { streamId: event.stream_id } : {}),
    ...(event.source ? { source: event.source } : {}),
    ...(event.response_sources !== undefined ? { responseSources: event.response_sources } : {}),
    ...(event.response_input_ids !== undefined ? { responseInputIds: event.response_input_ids } : {}),
  };
  if (state.closedAssistantIds.has(merged.id)) {
    state.closedAssistantIds = new Set(state.closedAssistantIds);
    state.closedAssistantIds.delete(merged.id);
  }
  state.activeAssistantId = merged.id;
  state.mergeReasoning = false;
  state.messages = replaceMessageAt(state.messages, targetIndex, merged);
  options.effects?.bodyWrites.add(merged.id);
}

function attachProjectedReasoning(
  state: ThreadProjectionState,
  event: Extract<ThreadProjectionEvent, { event: "reasoning_delta" | "reasoning_end" }>,
  text: string,
  options: ThreadProjectionOptions,
): void {
  const turn = turnFieldsForProjection(state, event, "reasoning");
  const streamIndex = event.stream_id ? state.messages.findIndex((message) => (
    message.reasoningStreamId === event.stream_id && matchesTurn(message, turn)
  )) : -1;
  if (streamIndex >= 0) {
    const target = state.messages[streamIndex];
    const continues = state.mergeReasoning && state.activeAssistantId === target.id;
    if (event.event === "reasoning_delta" && !target.reasoningStreaming && !continues) return;
    const separator = target.reasoning && !target.reasoningStreaming ? "\n\n" : "";
    state.messages = replaceMessageAt(state.messages, streamIndex, {
      ...target,
      reasoning: event.event === "reasoning_end" ? text : (target.reasoning ?? "") + separator + text,
      reasoningStreaming: event.event === "reasoning_delta" || target.reasoningStreaming,
      ...(!target.content ? positionedTurnFields(target, turn, options) : {}),
    });
    options.effects?.bodyWrites.add(target.id);
    return;
  }
  const activeAssistantBeforeContinuation = state.activeAssistantId;
  const continuationIndex = state.mergeReasoning
    ? activeAssistantIndex(state, turn)
    : null;
  if (continuationIndex !== null) {
    const target = state.messages[continuationIndex];
    const separator = target.reasoning && !target.reasoningStreaming ? "\n\n" : "";
    state.messages = replaceMessageAt(state.messages, continuationIndex, {
      ...target,
      reasoning: (target.reasoning ?? "") + separator + text,
      reasoningStreaming: true,
      ...(event.stream_id ? { reasoningStreamId: event.stream_id } : {}),
    });
    options.effects?.bodyWrites.add(target.id);
    return;
  }

  if (state.fileEditSegmentId || activeAssistantBeforeContinuation) {
    if (activeAssistantBeforeContinuation && !state.activeAssistantId) {
      state.closedAssistantIds = new Set(state.closedAssistantIds).add(activeAssistantBeforeContinuation);
    }
    const closed = closeThreadProjectionAnswer(state, options.mutableCollections);
    Object.assign(state, clearThreadProjectionActivity(closed));
  }
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const candidate = state.messages[index];
    if (candidate.role === "user" || candidate.kind === "trace") break;
    if (candidate.role !== "assistant") continue;
    if (!matchesTurn(candidate, turn) || candidate.content.length > 0
      || (event.stream_id && candidate.reasoningStreamId && event.stream_id !== candidate.reasoningStreamId)) break;
    if (candidate.reasoningStreaming || (candidate.isStreaming && candidate.reasoning === undefined)) {
      const activitySegmentId = candidate.activitySegmentId
        ?? ensureProjectionActivitySegment(state);
      state.messages = replaceMessageAt(state.messages, index, {
        ...candidate,
        reasoning: (candidate.reasoning ?? "") + text,
        reasoningStreaming: true,
        activitySegmentId,
        ...positionedTurnFields(candidate, turn, options),
        ...(event.stream_id ? { reasoningStreamId: event.stream_id } : {}),
      });
      options.effects?.bodyWrites.add(candidate.id);
      return;
    }
    break;
  }

  const activitySegmentId = ensureProjectionActivitySegment(state);
  const id = projectionMessageId(event, options);
  state.messages = [
    ...state.messages,
    {
      id,
      role: "assistant",
      content: "",
      isStreaming: true,
      reasoning: text,
      reasoningStreaming: true,
      activitySegmentId,
      ...positionedTurnFields(undefined, turn, options),
      ...(event.stream_id ? { reasoningStreamId: event.stream_id } : {}),
      createdAt: projectionCreatedAt(event, options),
    },
  ];
  options.effects?.bodyWrites.add(id);
}

function absorbProjectedAssistantMessage(
  state: ThreadProjectionState,
  event: Extract<ThreadProjectionEvent, { event: "message" }>,
  message: Omit<UIMessage, "id" | "role" | "createdAt">,
  options: ThreadProjectionOptions,
): void {
  const last = state.messages[state.messages.length - 1];
  if (last && isReasoningOnlyPlaceholder(last) && matchesTurn(last, message)) {
    state.messages = [
      ...state.messages.slice(0, -1),
      {
        ...last,
        ...message,
        projectionStartSeq: last.projectionStartSeq ?? last.turnSeq ?? message.projectionStartSeq,
        isStreaming: false,
        reasoningStreaming: false,
      },
    ];
    options.effects?.consumed.add(last.id);
    options.effects?.bodyWrites.add(last.id);
    return;
  }
  const id = projectionMessageId(event, options);
  state.messages = [
    ...state.messages,
    {
      id,
      role: "assistant",
      createdAt: projectionCreatedAt(event, options),
      ...message,
    },
  ];
  options.effects?.bodyWrites.add(id);
}

function projectToolActivity(
  state: ThreadProjectionState,
  event: Extract<ThreadProjectionEvent, { event: "message" }>,
  options: ThreadProjectionOptions,
): void {
  Object.assign(state, closeThreadProjectionAnswer(state, options.mutableCollections));
  const structuredEvents = normalizeToolProgressEvents(event.tool_events);
  const visibleEvents = filterCoveredFileEditToolEvents(state.messages, structuredEvents);
  const structuredLines = toolTraceLinesFromEvents(visibleEvents);
  const lines = structuredLines.length > 0
    ? structuredLines
    : structuredEvents.length > 0
      ? []
      : event.text
        ? [event.text]
        : [];
  const deferredDetail = event.trace_detail;
  if (lines.length === 0 && !deferredDetail) return;

  const segmentId = ensureProjectionActivitySegment(state);
  const turn = turnFieldsForProjection(state, event, "activity");
  const last = state.messages[state.messages.length - 1];
  if (
    last
    && last.kind === "trace"
    && !last.isStreaming
    && !last.traceDetail
    && !deferredDetail
    && (!last.activitySegmentId || last.activitySegmentId === segmentId)
  ) {
    const previousTraces = last.traces?.length
      ? last.traces
      : last.content
        ? [last.content]
        : [];
    const mergedEvents = visibleEvents.length > 0
      ? mergeToolProgressEvents(last.toolEvents, visibleEvents)
      : last.toolEvents;
    const mergedLines = visibleEvents.length > 0
      ? mergeToolProgressTraceLines(
          previousTraces,
          last.toolEvents,
          structuredLines,
          visibleEvents,
        )
      : null;
    state.messages = [
      ...state.messages.slice(0, -1),
      {
        ...last,
        traces: mergedLines ?? [...previousTraces, ...lines],
        content: mergedLines
          ? mergedLines[mergedLines.length - 1]
          : lines[lines.length - 1],
        toolEvents: mergedEvents,
        activitySegmentId: last.activitySegmentId ?? segmentId,
        ...positionedTurnFields(last, turn, options),
      },
    ];
    options.effects?.bodyWrites.add(last.id);
    return;
  }
  const id = projectionMessageId(event, options);
  state.messages = [
    ...state.messages,
    {
      id,
      role: "tool",
      kind: "trace",
      content: lines[lines.length - 1] ?? "",
      traces: lines,
      ...(visibleEvents.length ? { toolEvents: visibleEvents } : {}),
      ...(deferredDetail ? { traceDetail: deferredDetail } : {}),
      activitySegmentId: segmentId,
      ...positionedTurnFields(undefined, turn, options),
      createdAt: projectionCreatedAt(event, options),
    },
  ];
  options.effects?.bodyWrites.add(id);
}

function projectFileEdits(
  state: ThreadProjectionState,
  event: Extract<ThreadProjectionEvent, { event: "file_edit" }>,
  options: ThreadProjectionOptions,
): void {
  Object.assign(state, closeThreadProjectionAnswer(state, options.mutableCollections));
  const normalized = mergeFileEdits(undefined, event.edits);
  if (normalized.length === 0) return;
  const turn = turnFieldsForProjection(state, event, "activity");
  const opensPhase = normalized.some(
    (edit) => edit.status === "editing" || edit.phase === "start",
  );
  let segmentId = state.fileEditSegmentId;
  if (!segmentId && opensPhase) {
    segmentId = detachedProjectionActivitySegment(state);
    state.fileEditSegmentId = segmentId;
  }
  const base = stripCoveredFileEditToolHintsFromMessages(state.messages, normalized, turn, options.effects);
  const targetIndex = findFileEditTraceIndex(base, segmentId, normalized);
  if (targetIndex !== null) {
    const target = base[targetIndex];
    segmentId = target.activitySegmentId ?? segmentId ?? detachedProjectionActivitySegment(state);
    if (opensPhase) state.fileEditSegmentId = segmentId;
    state.messages = replaceMessageAt(base, targetIndex, {
      ...target,
      fileEdits: mergeFileEdits(target.fileEdits, normalized),
      activitySegmentId: segmentId,
      ...positionedTurnFields(target, turn, options),
    });
    options.effects?.bodyWrites.add(target.id);
    return;
  }
  segmentId = segmentId ?? detachedProjectionActivitySegment(state);
  if (opensPhase) state.fileEditSegmentId = segmentId;
  const id = projectionMessageId(event, options);
  state.messages = [
    ...base,
    {
      id,
      role: "tool",
      kind: "trace",
      content: "",
      traces: [],
      fileEdits: normalized,
      activitySegmentId: segmentId,
      ...positionedTurnFields(undefined, turn, options),
      createdAt: projectionCreatedAt(event, options),
    },
  ];
  options.effects?.bodyWrites.add(id);
}

export function projectThreadEvent(
  previous: ThreadProjectionState,
  event: ThreadProjectionEvent,
  options: ThreadProjectionOptions,
): ThreadProjectionState {
  if (!options.index) return reduceThreadEvent(previous, event, options);
  options.index.sync(previous.messages);
  const effects = options.effects ?? { bodyWrites: new Set<string>(), consumed: new Set<string>() };
  const state = reduceThreadEvent(previous, event, { ...options, effects });
  options.index?.sync(state.messages, effects);
  return state;
}

function reduceThreadEvent(
  previous: ThreadProjectionState,
  event: ThreadProjectionEvent,
  options: ThreadProjectionOptions,
): ThreadProjectionState {
  const state: ThreadProjectionState = { ...previous };

  if (event.event === "model_request") {
    if (!event.turn_id || state.closedTurnIds.has(event.turn_id)) return state;
    const previousRequest = state.modelRequests.get(event.turn_id);
    if (previousRequest?.ended
      || previousRequest?.retiredRunIds.includes(event.run_id)
      || (previousRequest?.runId === event.run_id && event.sequence <= previousRequest.sequence)
      || (previousRequest?.turnSeq !== undefined && event.turn_seq !== undefined
        && event.turn_seq <= previousRequest.turnSeq)) return state;
    const modelRequest: UIModelRequestSnapshot = {
      ...previousRequest,
      createdAt: previousRequest?.createdAt ?? projectionCreatedAt(event, options),
      runId: event.run_id,
      sequence: event.sequence,
      turnSeq: event.turn_seq,
      ...((event.phase === "completed" || event.phase === "failed")
        && (event.usage?.request_count ?? 0) > (
          previousRequest?.runId === event.run_id ? previousRequest.usage?.request_count ?? 0 : 0
        ) ? { usageTurnSeq: event.turn_seq } : {}),
      retiredRunIds: previousRequest && previousRequest.runId !== event.run_id
        ? [...previousRequest.retiredRunIds, previousRequest.runId]
        : previousRequest?.retiredRunIds ?? [],
      ...(event.usage !== undefined ? { usage: event.usage } : {}),
      ...(event.round_usages !== undefined ? { roundUsages: event.round_usages.slice(-8) } : {}),
      ...(event.context_window_tokens !== undefined ? { contextWindowTokens: event.context_window_tokens } : {}),
      ...(event.context_graph ? { contextSnapshots: [
        ...(previousRequest?.contextSnapshots ?? []).filter((s) => s.id !== event.request_id),
        { id: event.request_id, turnSeq: event.turn_seq, graph: event.context_graph, usage: event.request_usage === undefined
          ? (event.phase === "completed" ? event.round_usages?.at(-1) : undefined) : event.request_usage ?? undefined, contextWindowTokens: event.context_window_tokens },
      ] } : {}),
    };
    state.modelRequests = new Map(state.modelRequests).set(event.turn_id, modelRequest);
    return state;
  }

  if (event.event === "user_message") {
    const sessionMessageId = event.provenance?.session_message?.message_id?.trim();
    if (event.provenance?.session_message) {
      if (!sessionMessageId || state.messages.some(
        (message) => message.sessionMessage?.message_id === sessionMessageId,
      )) return state;
    } else if (event.turn_id) {
      const existing = state.messages.findIndex((message) => message.role === "user" && message.turnId === event.turn_id);
      if (existing >= 0) {
        const entry = entryChannelFields(event);
        const media = !options.persisted && event.media_urls?.length
          ? event.media_urls.map((item) => toMediaAttachment(item)) : undefined;
        const message = state.messages[existing];
        if (media || (entry.entryChannel && message.entryChannel !== entry.entryChannel)) {
          state.messages = replaceMessageAt(state.messages, existing, {
            ...message,
            ...entry,
            ...(media ? {
              media,
              images: media.every((item) => item.kind === "image")
                ? media.map(({ url, name }) => ({ url, name })) : undefined,
            } : {}),
          });
          options.effects?.bodyWrites.add(message.id);
        }
        return state;
      }
    }
    // Live input admission does not end the answer currently being generated.
    // Historical records retain their existing implicit segment boundaries.
    if (options.persisted) {
      if (state.activeAssistantId) {
        state.messages = state.messages.map((message) => (
          message.id === state.activeAssistantId ? { ...message, isStreaming: false } : message
        ));
      }
      state.messages = closeReasoningStream(state.messages);
      Object.assign(state, resetThreadProjectionCursor(state, state.messages));
    } else if (sessionMessageId) {
      Object.assign(state, clearThreadProjectionActivity(state));
    }
    const media = event.media_urls?.map((item) => toMediaAttachment(item));
    const turn = turnFieldsFromEvent(event, "user");
    const row: UIMessage = {
      id: !options.persisted && sessionMessageId ? `session-message:${sessionMessageId}` : projectionMessageId(event, options),
      inputId: event.input_id,
      role: "user",
      content: event.text,
      createdAt: projectionCreatedAt(event, options),
      ...turn,
      ...entryChannelFields(event),
      ...(!options.persisted ? { deliveryStatus: "accepted" as const } : {}),
      ...(media?.length ? { media } : {}),
      ...(event.cli_apps?.length ? { cliApps: event.cli_apps } : {}),
      ...(event.mcp_presets?.length ? { mcpPresets: event.mcp_presets } : {}),
      ...(event.session_mentions?.length ? { sessionMentions: event.session_mentions } : {}),
      ...(event.provenance?.session_message
        ? { sessionMessage: event.provenance.session_message }
        : {}),
    };
    if (media?.length && media.every((item) => item.kind === "image")) {
      row.images = media.map(({ url, name }) => ({ url, name }));
    }
    state.messages = [...state.messages, row];
    options.effects?.bodyWrites.add(row.id);
    return state;
  }

  if (event.event === "delta") {
    if (event.text) {
      state.activitySegmentId = null;
      state.fileEditSegmentId = null;
      appendAnswerText(state, event, options);
    }
    return state;
  }

  if (event.event === "stream_end") {
    const turn = turnFieldsForProjection(state, event, "answer");
    const mergeNext = event.resuming === true && event.merge_next === true;
    const streamKey = answerStreamKey(turn, event.stream_id);
    const wireClosed = streamKey !== undefined && state.closedAnswerStreamIds.has(streamKey);
    if (streamKey && !mergeNext && !wireClosed) {
      if (!options.mutableCollections) state.closedAnswerStreamIds = new Set(state.closedAnswerStreamIds);
      state.closedAnswerStreamIds.add(streamKey);
    }
    let targetIndex = answerStreamIndex(state, turn, event.stream_id, options.index);
    let text = event.text;
    // Older completed records can span a hosted tool. Their snapshots already
    // use rewritten text; live streams now end before the tool starts.
    if (options.persisted && event.stream_id && typeof text === "string") {
      let offset = 0;
      const positions = options.index?.answer(event.stream_id);
      if (positions) {
        for (const index of positions) {
          if (index < (targetIndex ?? state.messages.length) && matchesTurn(state.messages[index], turn)) {
            offset += state.messages[index].content.length;
          }
        }
      } else for (let index = 0; index < (targetIndex ?? state.messages.length); index++) {
        const row = state.messages[index];
        if (row.streamId === event.stream_id && matchesTurn(row, turn)) offset += row.content.length;
      }
      if (targetIndex !== null && state.closedAssistantIds.has(state.messages[targetIndex].id)
        && !wireClosed && text.length > offset + state.messages[targetIndex].content.length) {
        offset += state.messages[targetIndex].content.length;
        targetIndex = null;
      }
      text = text.slice(offset);
    }
    if (targetIndex === null && typeof text !== "string") return state;
    const wasClosed = targetIndex !== null && state.closedAssistantIds.has(state.messages[targetIndex].id);
    if (targetIndex === null && typeof text === "string") {
      const id = projectionMessageId(event, options);
      state.messages = [...state.messages, {
        id,
        role: "assistant",
        content: text,
        isStreaming: true,
        ...entryChannelFields(event),
        ...positionedTurnFields(undefined, turn, options),
        ...(event.stream_id ? { streamId: event.stream_id } : {}),
        ...(event.source ? { source: event.source } : {}),
        ...(event.response_sources !== undefined ? { responseSources: event.response_sources } : {}),
        ...(event.response_input_ids !== undefined ? { responseInputIds: event.response_input_ids } : {}),
        createdAt: projectionCreatedAt(event, options),
      }];
      options.effects?.bodyWrites.add(id);
      targetIndex = state.messages.length - 1;
    } else if (targetIndex !== null && (typeof text === "string" || event.source || event.entry_channel
      || event.response_sources !== undefined || event.response_input_ids !== undefined)) {
      const target = state.messages[targetIndex];
      state.messages = replaceMessageAt(state.messages, targetIndex, {
        ...target,
        ...(typeof text === "string" ? { content: text } : {}),
        ...entryChannelFields(event),
        ...positionedTurnFields(target, turn, options),
        ...(event.stream_id ? { streamId: event.stream_id } : {}),
        ...(event.source ? { source: event.source } : {}),
        ...(event.response_sources !== undefined ? { responseSources: event.response_sources } : {}),
        ...(event.response_input_ids !== undefined ? { responseInputIds: event.response_input_ids } : {}),
      });
      if (typeof text === "string") options.effects?.bodyWrites.add(target.id);
    }
    if (wasClosed || wireClosed) return state;
    if (targetIndex !== null) state.activeAssistantId = state.messages[targetIndex].id;
    state.mergeReasoning = mergeNext && state.activeAssistantId !== null;
    if (!mergeNext) Object.assign(state, closeThreadProjectionAnswer(state, options.mutableCollections));
    return state;
  }

  if (event.event === "reasoning_delta") {
    if (event.text) {
      attachProjectedReasoning(state, event, event.text, options);
    }
    return state;
  }

  if (event.event === "reasoning_end") {
    if (event.text) attachProjectedReasoning(state, event, event.text, options);
    state.messages = closeReasoningStream(
      state.messages,
      options.persisted ? undefined : options.now,
      turnFieldsForProjection(state, event, "reasoning"),
      event.stream_id,
    );
    return state;
  }

  if (event.event === "context_compaction") {
    Object.assign(state, closeThreadProjectionAnswer(state, options.mutableCollections));
    if (event.phase === "succeeded") {
      state.modelRequests = new Map(Array.from(state.modelRequests, ([turn, request]) =>
        [turn, { ...request, contextSnapshots: [] }]));
    }
    const id = `compaction-${event.compaction_id}`;
    const existing = state.messages.findIndex((message) => message.id === id);
    const message: UIMessage = {
      id,
      role: "assistant",
      content: "",
      kind: "compaction",
      createdAt: projectionCreatedAt(event, options),
      compaction: {
        id: event.compaction_id,
        phase: event.phase,
        turnSeq: event.turn_seq,
        reason: event.reason,
        ...(event.context_snapshot ? { contextSnapshot: {
          id, graph: event.context_snapshot.graph,
          estimatedTokens: event.context_snapshot.estimated_tokens,
          contextWindowTokens: event.context_snapshot.context_window_tokens,
        } } : event.context_graph ? { contextSnapshot: { id, graph: event.context_graph } } : {}),
        ...(!options.persisted ? { announce: true } : {}),
      },
      ...positionedTurnFields(state.messages[existing], turnFieldsForProjection(state, event, "activity"), options),
    };
    if (existing < 0) state.messages = [...state.messages, message];
    else state.messages = replaceMessageAt(state.messages, existing, {
      ...message,
      createdAt: state.messages[existing].createdAt,
    });
    options.effects?.bodyWrites.add(id);
    state.activitySegmentId = null;
    state.fileEditSegmentId = null;
    return state;
  }

  if (event.event === "message") {
    if (event.kind === "reasoning") {
      if (event.text) {
        attachProjectedReasoning(state, {
          ...event,
          event: "reasoning_delta",
        }, event.text, options);
        state.messages = closeReasoningStream(
          state.messages,
          options.persisted ? undefined : options.now,
        );
      }
      return state;
    }
    if (event.kind === "tool_hint" || event.kind === "progress") {
      projectToolActivity(state, event, options);
      return state;
    }

    const media = event.media_urls?.map((item) => toMediaAttachment(item))
      ?? event.media?.map((url) => toMediaAttachment({ url }));
    const latencyMs = typeof event.latency_ms === "number" && event.latency_ms >= 0
      ? Math.round(event.latency_ms)
      : undefined;
    const sideChannel = event.side_channel === true || options.sideChannel;
    const projected = {
      content: event.text,
      ...entryChannelFields(event),
      ...(event.render_as === "text" ? { renderAs: event.render_as } : {}),
      ...(event.side_channel === true ? { sideChannel: true as const } : {}),
      ...(media?.length ? { media } : {}),
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(event.source ? { source: event.source } : {}),
      ...(event.response_sources !== undefined ? { responseSources: event.response_sources } : {}),
      ...(event.response_input_ids !== undefined ? { responseInputIds: event.response_input_ids } : {}),
      ...positionedTurnFields(
        sideChannel ? undefined : state.messages.find((message) => message.id === state.activeAssistantId),
        turnFieldsForProjection(state, event, "answer"),
        options,
      ),
    };
    if (sideChannel) {
      absorbProjectedAssistantMessage(state, event, projected, options);
      return state;
    }
    const activeId = state.activeAssistantId;
    Object.assign(state, closeThreadProjectionAnswer(state, options.mutableCollections));
    if (activeId) {
      state.messages = state.messages.filter((message) => {
        if (message.id !== activeId) return true;
        options.effects?.consumed.add(message.id);
        return false;
      });
    }
    absorbProjectedAssistantMessage(state, event, projected, options);
    state.activitySegmentId = null;
    state.fileEditSegmentId = null;
    return state;
  }

  if (event.event === "file_edit") {
    projectFileEdits(state, event, options);
    return state;
  }

  const stoppedId = event.outcome === "cancelled" && !options.sideChannel && event.turn_id
    ? `turn-stopped:${event.turn_id}:${event.turn_seq ?? ""}` : null;
  if (stoppedId && state.messages.some((row) => row.id === stoppedId)) return state;
  const turn = turnFieldsForProjection(state, event, "complete");
  state.activitySegmentId = null;
  state.fileEditSegmentId = null;
  state.messages = finalizeStreamedTurn(state.messages);
  const modelRequests = new Map(state.modelRequests);
  for (const [turnId, snapshot] of modelRequests) {
    if (turn.turnId && turnId !== turn.turnId) continue;
    modelRequests.set(turnId, { ...snapshot, ended: true,
      turnSeq: event.turn_seq ?? snapshot.turnSeq,
      ...(!options.persisted ? { completedAt: options.now } : {}),
      ...(event.usage !== undefined ? { usage: event.usage } : {}),
      ...(event.round_usages !== undefined ? { roundUsages: event.round_usages.slice(-8) } : {}),
      ...(event.context_window_tokens !== undefined ? { contextWindowTokens: event.context_window_tokens } : {}),
    });
  }
  state.modelRequests = modelRequests;
  const latencyMs = typeof event.latency_ms === "number" && event.latency_ms >= 0
    ? Math.round(event.latency_ms)
    : undefined;
  state.messages = stampLastAssistantCompletion(
    state.messages,
    {
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(event.usage ? { usage: event.usage } : {}),
      ...(event.round_usages?.length ? { roundUsages: event.round_usages } : {}),
      ...(typeof event.context_window_tokens === "number"
        ? { contextWindowTokens: event.context_window_tokens }
        : {}),
      ...(!options.persisted ? { completedAt: options.now } : {}),
    },
    turn.turnId,
  );
  if (stoppedId) {
    const notice: UIMessage = {
      id: stoppedId, role: "system", kind: "turn_stopped", content: "", ...turn,
      createdAt: projectionCreatedAt(event, options), ...(!options.persisted && { announceStop: true }),
    };
    // A newer prompt can already be visible when the stopped turn settles.
    let after = state.messages.length;
    while (after > 0 && state.messages[after - 1].turnId !== turn.turnId) after--;
    state.messages = after === 0 || after === state.messages.length ? [...state.messages, notice]
      : [...state.messages.slice(0, after), notice, ...state.messages.slice(after)];
    options.effects?.bodyWrites.add(stoppedId);
  }
  state.activeAssistantId = null;
  state.closedAssistantIds = new Set();
  state.closedAnswerStreamIds = new Set();
  state.mergeReasoning = false;
  if (event.turn_id) {
    if (state.turnAliases.has(event.turn_id)) {
      state.turnAliases = new Map(state.turnAliases);
      state.turnAliases.delete(event.turn_id);
    } else state.closedTurnIds = new Set(state.closedTurnIds).add(event.turn_id);
  }
  return state;
}

export function projectThreadEvents(events: ThreadProjectionEvent[]): UIMessage[] {
  let state = createThreadProjectionState();
  const lookup = new ThreadProjectionIndex();
  events.forEach((event, index) => {
    state = projectThreadEvent(state, event, {
      createId: () => `history-${index}`,
      now: 0,
      persisted: true,
      index: lookup,
      mutableCollections: true,
    });
  });
  return state.messages.map((row) => {
    const message = { ...row };
    delete message.isStreaming;
    delete message.reasoningStreaming;
    return message;
  });
}
