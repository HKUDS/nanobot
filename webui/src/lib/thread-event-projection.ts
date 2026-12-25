import { toMediaAttachment } from "@/lib/media";
import { ThreadProjectionIndex } from "./thread-projection-index";
import { mergeToolProgress, normalizeToolProgressEvents, toolTraceLinesFromEvents } from "@/lib/tool-traces";
import type {
  ThreadProjectionEvent, ToolProgressEvent, UIFileEdit, UIMessage, UIModelRequestSnapshot, UITurnPhase,
} from "@/lib/types";

export type { ThreadProjectionEvent } from "@/lib/types";
export type UIMessageTurnFields = Pick<UIMessage, "turnId" | "turnPhase" | "turnSeq">;
type EventOf<K extends ThreadProjectionEvent["event"]> = Extract<ThreadProjectionEvent, { event: K }>;

export interface ThreadProjectionState {
  messages: UIMessage[];
  modelRequests: ReadonlyMap<string, UIModelRequestSnapshot>;
  activeAssistantId: string | null;
  closedAssistantIds: Set<string>;
  closedAnswerStreamIds: Set<string>;
  mergeReasoning: boolean;
  activitySegmentId: string | null;
  fileEditSegmentId: string | null;
  activitySegmentCounter: number;
  closedTurnIds: Set<string>;
  turnAliases: Map<string, string>;
}

export interface ThreadProjectionEffects {
  bodyWrites: Set<string>;
  consumed: Set<string>;
}

export interface ThreadProjectionOptions {
  createId: () => string;
  now: number;
  persisted?: boolean;
  sideChannel?: boolean;
  startSeq?: number;
  effects?: ThreadProjectionEffects;
  index?: ThreadProjectionIndex;
  mutableCollections?: boolean;
}

export function turnFieldsFromEvent(
  ev: { turn_id?: string; turn_phase?: UITurnPhase; turn_seq?: number },
  fallbackPhase?: UITurnPhase,
): UIMessageTurnFields {
  const fields: UIMessageTurnFields = {};
  if (typeof ev.turn_id === "string" && ev.turn_id) fields.turnId = ev.turn_id;
  const phase = ev.turn_phase ?? fallbackPhase;
  if (phase) fields.turnPhase = phase;
  if (typeof ev.turn_seq === "number" && Number.isFinite(ev.turn_seq)) fields.turnSeq = ev.turn_seq;
  return fields;
}

function matchesTurn(row: UIMessage, turn: UIMessageTurnFields): boolean {
  return !turn.turnId || !row.turnId || row.turnId === turn.turnId;
}

function isAssistant(row: UIMessage, turn: UIMessageTurnFields): boolean {
  return row.role === "assistant" && row.kind !== "trace" && matchesTurn(row, turn);
}

export function finalizeStreamedTurn(prev: UIMessage[], turn: UIMessageTurnFields = {}): UIMessage[] {
  return prev.map((row) => row.isStreaming && matchesTurn(row, turn)
    ? { ...row, isStreaming: false, reasoningStreaming: false } : row);
}

function freshCursor() {
  return {
    activeAssistantId: null, closedAssistantIds: new Set<string>(), closedAnswerStreamIds: new Set<string>(),
    mergeReasoning: false, activitySegmentId: null, fileEditSegmentId: null,
  };
}

export function createThreadProjectionState(messages: UIMessage[] = []): ThreadProjectionState {
  return { ...freshCursor(), messages, modelRequests: new Map(), activitySegmentCounter: 0,
    closedTurnIds: new Set(), turnAliases: new Map() };
}

export function resetThreadProjectionCursor(
  state: ThreadProjectionState, messages: UIMessage[] = state.messages,
): ThreadProjectionState {
  return { ...state, ...freshCursor(), messages,
    closedTurnIds: new Set(state.closedTurnIds), turnAliases: new Map(state.turnAliases) };
}

export function clearThreadProjectionActivity(state: ThreadProjectionState): ThreadProjectionState {
  return { ...state, activitySegmentId: null, fileEditSegmentId: null };
}

function closeAnswer(state: ThreadProjectionState, mutable = false): void {
  if (!state.activeAssistantId) return;
  if (!mutable) state.closedAssistantIds = new Set(state.closedAssistantIds);
  state.closedAssistantIds.add(state.activeAssistantId);
  state.activeAssistantId = null;
  state.mergeReasoning = false;
}

export function closeThreadProjectionAnswer(state: ThreadProjectionState, mutableCollections = false): ThreadProjectionState {
  if (!state.activeAssistantId) return state;
  const next = { ...state };
  closeAnswer(next, mutableCollections);
  return next;
}

function replySource(event: EventOf<"delta" | "stream_end" | "message">) {
  if (!event.source && event.response_sources === undefined && event.response_input_ids === undefined) return;
  return {
    ...(event.source && { source: event.source }),
    ...(event.response_sources !== undefined && { responseSources: event.response_sources }),
    ...(event.response_input_ids !== undefined && { responseInputIds: event.response_input_ids }),
  };
}

function latency(ms?: number) {
  return typeof ms === "number" && ms >= 0 ? { latencyMs: Math.round(ms) } : undefined;
}

function requestUsage(event: EventOf<"model_request" | "turn_end">) {
  return {
    ...(event.usage !== undefined && { usage: event.usage }),
    ...(event.round_usages !== undefined && { roundUsages: event.round_usages.slice(-8) }),
    ...(event.context_window_tokens !== undefined && { contextWindowTokens: event.context_window_tokens }),
  };
}

const FILE_EDIT_TOOL_NAMES = new Set(["write_file", "edit_file", "apply_patch"]);

function editCall(edit: UIFileEdit): string {
  return edit.call_id ? `${edit.call_id}|${edit.tool}` : `${edit.tool}|${edit.path}`;
}

function editKey(edit: UIFileEdit): string {
  return edit.call_id && edit.path ? `${editCall(edit)}|${edit.path}` : editCall(edit);
}

function hintCall(event: ToolProgressEvent & { function?: { name?: unknown } }): string | undefined {
  const name = typeof event.name === "string" ? event.name : event.function?.name;
  if (typeof name === "string" && FILE_EDIT_TOOL_NAMES.has(name) && typeof event.call_id === "string" && event.call_id) {
    return `${event.call_id}|${name}`;
  }
}

function lineCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function normalizeEdit(edit: UIFileEdit): UIFileEdit {
  const status = edit.phase === "error" ? "error" : edit.phase === "end" ? "done" : "editing";
  return {
    ...edit,
    call_id: edit.call_id || `${edit.tool}:${edit.path}`,
    added: lineCount(edit.added), deleted: lineCount(edit.deleted),
    status: edit.status === "error" || edit.status === "done" || edit.status === "editing" ? edit.status : status,
    ...(edit.pending && !edit.path && { pending: true }),
  };
}

function mergeEdits(previous: UIFileEdit[] | undefined, incoming: UIFileEdit[]): UIFileEdit[] {
  const next = previous?.slice() ?? [];
  const positions = new Map(next.map((edit, index) => [editKey(edit), index]));
  for (const edit of incoming) {
    const key = editKey(edit);
    let index = positions.get(key);
    if (index === undefined && edit.path) {
      const call = editCall(edit);
      const pending = next.findIndex((prior) => !prior.path && prior.pending && editCall(prior) === call);
      if (pending >= 0) index = pending;
    }
    positions.set(key, index ?? next.length);
    if (index === undefined) next.push(edit);
    else {
      next[index] = { ...next[index], ...edit };
      if (edit.path && !edit.pending) delete next[index].pending;
    }
  }
  return next;
}

function traceLines(row: UIMessage): string[] {
  return row.traces?.length ? row.traces : row.content ? [row.content] : [];
}

function stripEditHints(row: UIMessage, calls: Set<string>): UIMessage | null {
  if (!row.toolEvents?.length) return row;
  const removed = new Set<string>();
  const events = row.toolEvents.filter((event) => {
    const key = hintCall(event);
    if (!key || !calls.has(key)) return true;
    for (const line of toolTraceLinesFromEvents([event])) removed.add(line);
    return false;
  });
  if (events.length === row.toolEvents.length) return row;
  const traces = traceLines(row).filter((line) => !removed.has(line));
  if (!events.length && !row.fileEdits?.length && !row.media?.length && !traces.some((line) => line.trim())) return null;
  return { ...row, traces, content: traces.at(-1) ?? "", toolEvents: events.length ? events : undefined };
}

// One event owns a shallow state copy. Copy the row array only on its first write;
// body writes (unlike stream flags or usage) also transfer transcript ownership.
class EventProjection {
  readonly state: ThreadProjectionState;
  readonly effects?: ThreadProjectionEffects;
  private readonly original: UIMessage[];

  constructor(previous: ThreadProjectionState, private readonly options: ThreadProjectionOptions) {
    this.state = { ...previous };
    this.original = previous.messages;
    this.effects = options.effects ?? (options.index ? { bodyWrites: new Set<string>(), consumed: new Set<string>() } : undefined);
  }

  private get rows() { return this.state.messages; }

  private writable(): UIMessage[] {
    if (this.rows === this.original) this.state.messages = this.original.slice();
    return this.rows;
  }

  private write(index: number, row: UIMessage, body = true): void {
    this.writable()[index < 0 ? this.rows.length : index] = row;
    if (body) this.effects?.bodyWrites.add(row.id);
  }

  private createdAt(event: ThreadProjectionEvent): number {
    const value = event.created_at_ms;
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value : this.options.persisted ? 0 : this.options.now;
  }

  private fresh(event: ThreadProjectionEvent, role: UIMessage["role"], id?: string): UIMessage {
    const key = event.projection_id;
    return { id: id ?? (typeof key === "string" && key ? key : this.options.createId()),
      role, content: "", createdAt: this.createdAt(event) };
  }

  private turn(event: ThreadProjectionEvent, phase: UITurnPhase): UIMessageTurnFields {
    const fields = turnFieldsFromEvent(event, phase);
    const id = fields.turnId;
    if (!id || !this.state.closedTurnIds.has(id)) return fields;
    let alias = this.state.turnAliases.get(id);
    if (!alias) {
      alias = `${id}:replay:${event.projection_id || event.created_at_ms || this.rows.length}`;
      this.state.turnAliases = new Map(this.state.turnAliases).set(id, alias);
    }
    fields.turnId = alias;
    return fields;
  }

  private position(
    target: UIMessage | undefined, turn: UIMessageTurnFields,
  ): UIMessageTurnFields & Pick<UIMessage, "projectionStartSeq"> {
    const start = target?.projectionStartSeq ?? target?.turnSeq ?? this.options.startSeq ?? turn.turnSeq;
    return start === undefined ? turn : { ...turn, projectionStartSeq: start };
  }

  private clearActivity(): void {
    this.state.activitySegmentId = null;
    this.state.fileEditSegmentId = null;
  }

  private segment(detached = false): string {
    const state = this.state;
    if (!detached && state.activitySegmentId) return state.activitySegmentId;
    const id = `activity-${++state.activitySegmentCounter}`;
    if (!detached) state.activitySegmentId = id;
    return id;
  }

  private activeIndex(turn: UIMessageTurnFields, lookup?: ThreadProjectionIndex): number {
    const id = this.state.activeAssistantId;
    if (!id) return -1;
    const index = lookup ? lookup.position(id) ?? -1 : this.rows.findIndex((row) => row.id === id);
    const row = this.rows[index];
    if (row?.isStreaming && isAssistant(row, turn)) return index;
    this.state.activeAssistantId = null;
    this.state.mergeReasoning = false;
    return -1;
  }

  private answerIndex(turn: UIMessageTurnFields, stream?: string): number {
    const lookup = this.options.index;
    if (stream && lookup) {
      let last = -1;
      for (const index of lookup.answer(stream)) {
        if (index > last && matchesTurn(this.rows[index], turn)) last = index;
      }
      if (last >= 0) return last;
    } else if (stream) {
      for (let i = this.rows.length - 1; i >= 0; i--) {
        const row = this.rows[i];
        if (row.role === "assistant" && row.streamId === stream && matchesTurn(row, turn)) return i;
      }
    }
    const active = this.activeIndex(turn, lookup);
    const index = active < 0 ? this.rows.length - 1 : active;
    const row = this.rows[index];
    if (!row?.isStreaming || !isAssistant(row, turn) || this.state.closedAssistantIds.has(row.id)) return -1;
    return stream && row.streamId && row.streamId !== stream ? -1 : index;
  }

  private replayPrefix(stream: string, turn: UIMessageTurnFields, before: number): number {
    let offset = 0;
    const positions = this.options.index?.answer(stream);
    if (positions) {
      for (const i of positions) {
        if (i < before && matchesTurn(this.rows[i], turn)) offset += this.rows[i].content.length;
      }
    } else {
      for (let i = 0; i < before; i++) {
        const row = this.rows[i];
        if (row.streamId === stream && matchesTurn(row, turn)) offset += row.content.length;
      }
    }
    return offset;
  }

  private answer(event: EventOf<"delta" | "stream_end">): void {
    const { state, options } = this;
    const ending = event.event === "stream_end";
    if (!ending && !event.text) return;
    if (!ending) this.clearActivity();
    const turn = this.turn(event, "answer");
    const stream = event.stream_id;
    const key = stream && JSON.stringify([turn.turnId ?? "", stream]);
    const wireClosed = !!key && state.closedAnswerStreamIds.has(key);
    if (!ending && wireClosed) return;
    const mergeNext = ending && event.resuming === true && event.merge_next === true;
    if (ending && key && !mergeNext && !wireClosed) {
      if (!options.mutableCollections) state.closedAnswerStreamIds = new Set(state.closedAnswerStreamIds);
      state.closedAnswerStreamIds.add(key);
    }

    let index = this.answerIndex(turn, stream);
    const closed = index >= 0 && state.closedAssistantIds.has(this.rows[index].id);
    let text = event.text;
    if (!ending) {
      if (closed) index = -1;
      if (index < 0) closeAnswer(state, options.mutableCollections);
      else if (event.text_from_seq === undefined) text = this.rows[index].content + event.text;
    } else if (options.persisted && stream && typeof text === "string") {
      // Persisted snapshots span earlier rows split by intervening activity.
      let offset = this.replayPrefix(stream, turn, index < 0 ? this.rows.length : index);
      if (closed && !wireClosed && text.length > offset + this.rows[index].content.length) {
        offset += this.rows[index].content.length;
        index = -1;
      }
      text = text.slice(offset);
    }
    const hasText = typeof text === "string";
    if (index < 0 && !hasText) return;
    const source = replySource(event);
    const target = this.rows[index];
    const row = target ?? this.fresh(event, "assistant");
    if (hasText || source) {
      this.write(index, {
        ...row,
        ...(hasText && { content: text }),
        ...((!ending || !target) && { isStreaming: true }),
        ...this.position(target, turn),
        ...(stream && { streamId: stream }),
        ...source,
      }, hasText);
    }
    if (ending && (wireClosed || (closed && target))) return;
    if (!ending && state.closedAssistantIds.has(row.id)) {
      state.closedAssistantIds = new Set(state.closedAssistantIds);
      state.closedAssistantIds.delete(row.id);
    }
    state.activeAssistantId = row.id;
    state.mergeReasoning = mergeNext;
    if (ending && !mergeNext) closeAnswer(state, options.mutableCollections);
  }

  private reasoningIndex(turn: UIMessageTurnFields, stream?: string): number {
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const row = this.rows[i];
      if (row.role === "user" || row.kind === "trace") break;
      if (row.role !== "assistant") continue;
      if (!matchesTurn(row, turn) || row.content.length
        || (stream && row.reasoningStreamId && stream !== row.reasoningStreamId)) break;
      if (row.reasoningStreaming || (row.isStreaming && row.reasoning === undefined)) return i;
      break;
    }
    return -1;
  }

  private closeReasoning(turn: UIMessageTurnFields = {}, stream?: string, identified = -1): void {
    for (let i = identified < 0 ? this.rows.length - 1 : identified; i >= 0; i--) {
      const row = this.rows[i];
      if (!row.reasoningStreaming) {
        if (identified >= 0) return;
        continue;
      }
      if (!matchesTurn(row, turn) || (stream && row.reasoningStreamId && stream !== row.reasoningStreamId)) continue;
      const closed = { ...row, reasoningStreaming: false };
      if (!this.options.persisted && row.latencyMs === undefined
        && Number.isFinite(row.createdAt) && row.createdAt > 1_000_000_000_000) {
        closed.latencyMs = Math.max(0, Math.round(this.options.now - row.createdAt));
      }
      this.write(i, closed, false);
      return;
    }
  }

  private reasoning(event: EventOf<"reasoning_delta" | "reasoning_end">): void {
    const { state } = this;
    const { text, stream_id: stream } = event;
    const ending = event.event === "reasoning_end";
    if (!text && !ending) return;
    const turn = this.turn(event, "reasoning");
    let index = stream ? this.rows.findIndex((row) => row.reasoningStreamId === stream && matchesTurn(row, turn)) : -1;
    const identified = index >= 0;
    if (text) {
      const active = state.activeAssistantId;
      if (!identified && state.mergeReasoning) index = this.activeIndex(turn);
      const continuation = !identified && index >= 0;
      if (index < 0) {
        if (state.fileEditSegmentId || active) {
          if (active && !state.activeAssistantId) state.closedAssistantIds = new Set(state.closedAssistantIds).add(active);
          closeAnswer(state, this.options.mutableCollections);
          this.clearActivity();
        }
        index = this.reasoningIndex(turn, stream);
      }
      const target = this.rows[index];
      if (identified && !ending && !target.reasoningStreaming
        && !(state.mergeReasoning && state.activeAssistantId === target.id)) return;
      const row = target ? { ...target } : this.fresh(event, "assistant");
      if (!target) row.isStreaming = true;
      const replace = !continuation && (event.text_from_seq !== undefined || (identified && ending));
      const separator = row.reasoning && !row.reasoningStreaming ? "\n\n" : "";
      row.reasoning = replace ? text : (row.reasoning ?? "") + separator + text;
      row.reasoningStreaming = identified && ending ? row.reasoningStreaming : true;
      if (stream) row.reasoningStreamId = stream;
      if (!identified && !continuation) row.activitySegmentId ??= this.segment();
      if (!continuation && !row.content) Object.assign(row, this.position(target, turn));
      this.write(index, row);
      if (index < 0) index = this.rows.length - 1;
    }
    if (ending) this.closeReasoning(turn, stream, stream ? index : -1);
  }

  private input(event: EventOf<"user_message">): void {
    const { state, options } = this;
    const session = event.provenance?.session_message;
    const sessionId = session?.message_id?.trim();
    const existing = !session && event.turn_id
      ? this.rows.findIndex((row) => row.role === "user" && row.turnId === event.turn_id) : -1;
    if (session && (!sessionId || this.rows.some((row) => row.sessionMessage?.message_id === sessionId))) return;
    if (existing >= 0 && (options.persisted || !event.media_urls?.length)) return;
    const media = event.media_urls?.map(toMediaAttachment);
    const images = media?.length && media.every((item) => item.kind === "image")
      ? media.map(({ url, name }) => ({ url, name })) : undefined;
    if (existing >= 0) {
      this.write(existing, { ...this.rows[existing], media, images });
      return;
    }
    if (options.persisted) {
      if (state.activeAssistantId) state.messages = this.rows.map((row) =>
        row.id === state.activeAssistantId ? { ...row, isStreaming: false } : row);
      this.closeReasoning();
      Object.assign(state, resetThreadProjectionCursor(state));
    } else if (sessionId) this.clearActivity();
    const id = !options.persisted && sessionId ? `session-message:${sessionId}` : undefined;
    this.write(-1, {
      ...this.fresh(event, "user", id), inputId: event.input_id, content: event.text,
      ...turnFieldsFromEvent(event, "user"),
      ...(!options.persisted && { deliveryStatus: "accepted" as const }),
      ...(media?.length && { media }),
      ...(images && { images }),
      ...(event.cli_apps?.length && { cliApps: event.cli_apps }),
      ...(event.mcp_presets?.length && { mcpPresets: event.mcp_presets }),
      ...(event.session_mentions?.length && { sessionMentions: event.session_mentions }),
      ...(session && { sessionMessage: session }),
    });
  }

  private message(event: EventOf<"message">): void {
    if (event.kind === "reasoning") {
      if (event.text) {
        this.reasoning({ ...event, event: "reasoning_delta" });
        this.closeReasoning();
      }
      return;
    }
    if (event.kind === "tool_hint" || event.kind === "progress") return this.activity(event);
    const { state, options } = this;
    const side = event.side_channel === true || options.sideChannel;
    const active = side ? null : state.activeAssistantId;
    const turn = this.turn(event, "answer");
    const position = this.position(active ? this.rows.find((row) => row.id === active) : undefined, turn);
    if (!side) {
      closeAnswer(state, options.mutableCollections);
      this.clearActivity();
      if (active) state.messages = this.rows.filter((row) => {
        if (row.id !== active) return true;
        this.effects?.consumed.add(row.id);
        return false;
      });
    }
    const last = this.rows.at(-1);
    const absorb = !!last && isAssistant(last, turn) && !last.content.trim() && !!last.reasoning
      && !last.reasoningStreaming && !last.media?.length;
    const media = event.media_urls?.map(toMediaAttachment) ?? event.media?.map((url) => toMediaAttachment({ url }));
    if (absorb) this.effects?.consumed.add(last.id);
    this.write(absorb ? this.rows.length - 1 : -1, {
      ...(absorb ? last : this.fresh(event, "assistant")),
      content: event.text,
      ...(event.render_as === "text" && { renderAs: event.render_as }),
      ...(event.side_channel === true && { sideChannel: true as const }),
      ...(media?.length && { media }),
      ...latency(event.latency_ms),
      ...replySource(event),
      ...position,
      ...(absorb && { isStreaming: false, reasoningStreaming: false,
        projectionStartSeq: last.projectionStartSeq ?? last.turnSeq ?? position.projectionStartSeq }),
    });
  }

  // Replace covered hints and find the newest compatible edit row in one backward pass.
  private editTarget(edits: UIFileEdit[], segment: string | null, turn: UIMessageTurnFields): number {
    const keys = new Set(edits.map(editKey));
    const calls = new Set(edits.map(editCall));
    let target = -1;
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const row = this.rows[i];
      if (row.role === "user") break;
      if (row.kind !== "trace") continue;
      const cleaned = matchesTurn(row, turn) ? stripEditHints(row, calls) : row;
      if (!cleaned) {
        this.effects?.bodyWrites.add(row.id);
        this.effects?.consumed.add(row.id);
        this.writable().splice(i, 1);
        if (target >= 0) target--;
        continue;
      }
      if (cleaned !== row) this.write(i, cleaned);
      if (target < 0 && ((segment && row.activitySegmentId === segment) || row.fileEdits?.some((edit) =>
        keys.has(editKey(edit)) || (!edit.path && edit.pending && calls.has(editCall(edit)))))) target = i;
    }
    return target;
  }

  private activity(event: EventOf<"file_edit" | "message">): void {
    const { state } = this;
    closeAnswer(state, this.options.mutableCollections);
    let index = -1;
    let segment: string;
    let turn: UIMessageTurnFields;
    let fields: Pick<UIMessage, "fileEdits" | "traces" | "toolEvents" | "traceDetail">;
    if (event.event === "file_edit") {
      const edits = mergeEdits(undefined, event.edits.filter((edit) => edit?.tool && (edit.path || edit.pending)).map(normalizeEdit));
      if (!edits.length) return;
      turn = this.turn(event, "activity");
      const opens = edits.some((edit) => edit.status === "editing" || edit.phase === "start");
      if (opens) state.fileEditSegmentId ??= this.segment(true);
      index = this.editTarget(edits, state.fileEditSegmentId, turn);
      const target = this.rows[index];
      segment = target?.activitySegmentId ?? state.fileEditSegmentId ?? this.segment(true);
      if (opens) state.fileEditSegmentId = segment;
      fields = target ? { fileEdits: mergeEdits(target.fileEdits, edits) } : { fileEdits: edits, traces: [] };
    } else {
      const events = normalizeToolProgressEvents(event.tool_events);
      const visible = events.filter((tool) => {
        const key = hintCall(tool);
        return !key || !this.rows.some((row) => row.fileEdits?.some((edit) => editCall(edit) === key));
      });
      const traces = events.length ? toolTraceLinesFromEvents(visible) : event.text ? [event.text] : [];
      const detail = event.trace_detail;
      if (!traces.length && !detail) return;
      segment = this.segment();
      turn = this.turn(event, "activity");
      const last = this.rows.at(-1);
      if (last?.kind === "trace" && !last.isStreaming && !last.traceDetail && !detail
        && (!last.activitySegmentId || last.activitySegmentId === segment)) {
        index = this.rows.length - 1;
        segment = last.activitySegmentId ?? segment;
        fields = visible.length ? mergeToolProgress(traceLines(last), last.toolEvents, traces, visible)
          : { traces: [...traceLines(last), ...traces], toolEvents: last.toolEvents };
      } else fields = { traces, ...(visible.length && { toolEvents: visible }), ...(detail && { traceDetail: detail }) };
    }
    const target = this.rows[index];
    this.write(index, {
      ...(target ?? { ...this.fresh(event, "tool"), kind: "trace" as const }),
      ...fields,
      ...(fields.traces && { content: fields.traces.at(-1) ?? "" }),
      activitySegmentId: segment,
      ...this.position(target, turn),
    });
  }

  private compaction(event: EventOf<"context_compaction">): void {
    const { state, options } = this;
    closeAnswer(state, options.mutableCollections);
    this.clearActivity();
    if (event.phase === "succeeded") {
      state.modelRequests = new Map(Array.from(state.modelRequests, ([turn, request]) =>
        [turn, { ...request, contextSnapshots: [] }]));
    }
    const id = `compaction-${event.compaction_id}`;
    const index = this.rows.findIndex((row) => row.id === id);
    const target = this.rows[index];
    const snapshot = event.context_snapshot;
    this.write(index, {
      id, role: "assistant", content: "", kind: "compaction",
      createdAt: target ? target.createdAt : this.createdAt(event),
      compaction: {
        id: event.compaction_id, phase: event.phase, turnSeq: event.turn_seq, reason: event.reason,
        ...(snapshot ? { contextSnapshot: { id, graph: snapshot.graph, estimatedTokens: snapshot.estimated_tokens,
          contextWindowTokens: snapshot.context_window_tokens } }
          : event.context_graph ? { contextSnapshot: { id, graph: event.context_graph } } : {}),
        ...(!options.persisted && { announce: true }),
      },
      ...this.position(target, this.turn(event, "activity")),
    });
  }

  private modelRequest(event: EventOf<"model_request">): void {
    const { state } = this;
    const { turn_id: turn, run_id: run, turn_seq: seq, sequence } = event;
    if (!turn || state.closedTurnIds.has(turn)) return;
    const prior = state.modelRequests.get(turn);
    const sameRun = prior !== undefined && prior.runId === run;
    if (prior?.ended || prior?.retiredRunIds.includes(run) || (sameRun && sequence <= prior.sequence)
      || (prior?.turnSeq !== undefined && seq !== undefined && seq <= prior.turnSeq)) return;
    const previousCount = sameRun ? prior.usage?.request_count ?? 0 : 0;
    const newUsage = (event.phase === "completed" || event.phase === "failed")
      && (event.usage?.request_count ?? 0) > previousCount;
    const request: UIModelRequestSnapshot = {
      ...prior,
      createdAt: prior?.createdAt ?? this.createdAt(event),
      runId: run, sequence, turnSeq: seq,
      ...(newUsage && { usageTurnSeq: seq }),
      retiredRunIds: prior && !sameRun ? [...prior.retiredRunIds, prior.runId] : prior?.retiredRunIds ?? [],
      ...requestUsage(event),
    };
    if (event.context_graph) {
      const usage = event.request_usage === undefined && event.phase === "completed"
        ? event.round_usages?.at(-1) : event.request_usage ?? undefined;
      request.contextSnapshots = [
        ...(prior?.contextSnapshots ?? []).filter((item) => item.id !== event.request_id),
        { id: event.request_id, turnSeq: seq, graph: event.context_graph, usage, contextWindowTokens: event.context_window_tokens },
      ];
    }
    state.modelRequests = new Map(state.modelRequests).set(turn, request);
  }

  private complete(event: EventOf<"turn_end">): void {
    const { state, options } = this;
    const stoppedId = event.outcome === "cancelled" && !options.sideChannel && event.turn_id
      ? `turn-stopped:${event.turn_id}:${event.turn_seq ?? ""}` : null;
    if (stoppedId && this.rows.some((row) => row.id === stoppedId)) return;
    const turn = this.turn(event, "complete");
    const completed = options.persisted ? {} : { completedAt: options.now };
    const requests = new Map(state.modelRequests);
    for (const [id, snapshot] of requests) {
      if (turn.turnId && id !== turn.turnId) continue;
      requests.set(id, { ...snapshot, ended: true, turnSeq: event.turn_seq ?? snapshot.turnSeq,
        ...completed, ...requestUsage(event) });
    }
    state.modelRequests = requests;
    state.messages = finalizeStreamedTurn(this.rows);
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const row = this.rows[i];
      if (!isAssistant(row, turn)) continue;
      this.write(i, {
        ...row, ...latency(event.latency_ms), ...completed, isStreaming: false,
        ...(event.usage && { usage: event.usage }),
        ...(event.round_usages?.length && { roundUsages: event.round_usages }),
        ...(typeof event.context_window_tokens === "number" && { contextWindowTokens: event.context_window_tokens }),
      }, false);
      break;
    }
    if (stoppedId) {
      let after = this.rows.length;
      while (after > 0 && this.rows[after - 1].turnId !== turn.turnId) after--;
      this.rows.splice(after || this.rows.length, 0, {
        ...this.fresh(event, "system", stoppedId), kind: "turn_stopped", ...turn,
        ...(!options.persisted && { announceStop: true }),
      });
      this.effects?.bodyWrites.add(stoppedId);
    }
    Object.assign(state, freshCursor());
    if (event.turn_id) {
      if (state.turnAliases.has(event.turn_id)) {
        state.turnAliases = new Map(state.turnAliases);
        state.turnAliases.delete(event.turn_id);
      } else state.closedTurnIds = new Set(state.closedTurnIds).add(event.turn_id);
    }
  }

  apply(event: ThreadProjectionEvent): void {
    switch (event.event) {
      case "model_request": return this.modelRequest(event);
      case "user_message": return this.input(event);
      case "delta":
      case "stream_end": return this.answer(event);
      case "reasoning_delta":
      case "reasoning_end": return this.reasoning(event);
      case "message": return this.message(event);
      case "file_edit": return this.activity(event);
      case "context_compaction": return this.compaction(event);
      case "turn_end": return this.complete(event);
    }
  }
}

export function projectThreadEvent(
  previous: ThreadProjectionState, event: ThreadProjectionEvent, options: ThreadProjectionOptions,
): ThreadProjectionState {
  options.index?.sync(previous.messages);
  const projection = new EventProjection(previous, options);
  projection.apply(event);
  options.index?.sync(projection.state.messages, projection.effects);
  return projection.state;
}

export function projectThreadEvents(events: ThreadProjectionEvent[]): UIMessage[] {
  let state = createThreadProjectionState();
  const lookup = new ThreadProjectionIndex();
  events.forEach((event, index) => {
    state = projectThreadEvent(state, event, {
      createId: () => `history-${index}`, now: 0, persisted: true, index: lookup, mutableCollections: true,
    });
  });
  return state.messages.map((row) => {
    const message = { ...row };
    delete message.isStreaming;
    delete message.reasoningStreaming;
    return message;
  });
}
