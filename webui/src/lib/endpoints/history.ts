import { isContextGraph, isContextInspection } from "@/lib/context-graph";
import { isReadPosition, parseSessionReadState } from "../../../../packages/client-events/read-state";
import { isCompactionPhase, isCompactionReason } from "../../../../packages/client-events/notifications";
import type {
  ContextGraph, PromptIndex, ThreadProjectionEvent, WebuiThreadPersistedPayload,
  WebuiThreadTraceDetailPayload,
} from "../types";
import { fetchWithTimeout } from "../http";
import { ApiError } from "./transport";

interface FetchWebuiThreadOptions {
  limit?: number;
  direction?: "latest";
  before?: string | null;
  after?: string | null;
  signal?: AbortSignal;
  revision?: string;
  cached?: WebuiThreadPersistedPayload;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRecordArray(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value) && value.every(isRecord);
}

function isProjectionMedia(value: unknown): boolean {
  return isRecord(value)
    && typeof value.url === "string"
    && (value.name === undefined || typeof value.name === "string")
    && (value.kind === undefined || ["image", "video", "file"].includes(String(value.kind)));
}

function hasStringField(value: Record<string, unknown>, field: string): boolean {
  return typeof value[field] === "string";
}

function isTurnFileDiff(value: unknown): boolean {
  if (!isRecord(value) || !Number.isSafeInteger(value.added) || Number(value.added) < 0
    || !Number.isSafeInteger(value.deleted) || Number(value.deleted) < 0) return false;
  const diff = value.diff;
  return diff === undefined || (isRecord(diff) && typeof diff.format === "string"
    && (diff.context === undefined || typeof diff.context === "number")
    && (diff.truncated === undefined || typeof diff.truncated === "boolean")
    && (diff.text === undefined || typeof diff.text === "string"));
}

function isProjectionFileEdit(value: unknown): boolean {
  return isRecord(value)
    && hasStringField(value, "call_id")
    && hasStringField(value, "tool")
    && hasStringField(value, "path")
    && typeof value.added === "number"
    && typeof value.deleted === "number"
    && (value.turn_diff == null || isTurnFileDiff(value.turn_diff))
    && ["editing", "done", "error"].includes(String(value.status));
}

function hasValidProjectionMetadata(value: Record<string, unknown>): boolean {
  return (
    (value.projection_id === undefined || typeof value.projection_id === "string")
    && (value.created_at_ms === undefined || typeof value.created_at_ms === "number")
    && (value.turn_id === undefined || typeof value.turn_id === "string")
    && (value.turn_phase === undefined || [
      "user", "reasoning", "activity", "answer", "complete",
    ].includes(String(value.turn_phase)))
    && (value.turn_seq === undefined || typeof value.turn_seq === "number")
    && (value.input_id === undefined || typeof value.input_id === "string")
    && (value.response_input_ids === undefined || (Array.isArray(value.response_input_ids)
      && value.response_input_ids.every((id: unknown) => typeof id === "string")))
    && (
      value.response_sources === undefined
      || (isRecordArray(value.response_sources) && value.response_sources.every((source) => (
        typeof source.provider === "string" && source.provider.length > 0
        && typeof source.model === "string" && source.model.length > 0
        && typeof source.preset === "string" && source.preset.length > 0
        && (source.fallback === undefined || typeof source.fallback === "boolean")
      )))
    )
    && (
      value.source === undefined
      || (
        isRecord(value.source)
        && typeof value.source.kind === "string"
        && (value.source.label === undefined || typeof value.source.label === "string")
      )
    )
  );
}

function isProjectionTraceDetail(value: unknown): boolean {
  return isRecord(value)
    && typeof value.ref === "string"
    && /^\d{1,12}\.history-[0-9a-f]{20}$/.test(value.ref)
    && typeof value.bytes === "number"
    && Number.isFinite(value.bytes)
    && value.bytes >= 0
    && typeof value.traceCount === "number"
    && Number.isInteger(value.traceCount)
    && value.traceCount >= 0;
}

function parseThreadProjectionEvent(value: unknown, validatedGraphs: ReadonlySet<unknown> = new Set()): ThreadProjectionEvent {
  if (!isRecord(value) || typeof value.event !== "string" || typeof value.chat_id !== "string") {
    throw new Error("Invalid WebUI thread event");
  }
  if (!hasValidProjectionMetadata(value)
    || (value.stream_id !== undefined && typeof value.stream_id !== "string")
    || (value.projection_receipts !== undefined && (
      !Array.isArray(value.projection_receipts)
      || !value.projection_receipts.every((receipt: unknown) => isRecord(receipt)
        && typeof receipt.turn_id === "string" && receipt.turn_id.length > 0
        && Array.isArray(receipt.ranges)
        && receipt.ranges.every((range: unknown) => Array.isArray(range)
          && range.length === 2 && Number.isSafeInteger(range[0]) && range[0] >= 0
          && Number.isSafeInteger(range[1]) && range[1] >= range[0]))
    ))) {
    throw new Error("Invalid WebUI thread event metadata");
  }
  switch (value.event) {
    case "user_message":
      if (typeof value.text !== "string" || typeof value.starts_turn !== "boolean") break;
      if (value.media_urls !== undefined && (
        !Array.isArray(value.media_urls) || !value.media_urls.every(isProjectionMedia)
      )) break;
      if (value.cli_apps !== undefined && (
        !isRecordArray(value.cli_apps) || !value.cli_apps.every((item) => hasStringField(item, "name"))
      )) break;
      if (value.mcp_presets !== undefined && (
        !isRecordArray(value.mcp_presets)
        || !value.mcp_presets.every((item) => hasStringField(item, "name"))
      )) break;
      if (value.session_mentions !== undefined && (
        !isRecordArray(value.session_mentions)
        || !value.session_mentions.every((item) => (
          hasStringField(item, "name")
          && hasStringField(item, "session_key")
          && hasStringField(item, "title")
        ))
      )) break;
      if (value.provenance !== undefined && (
        !isRecord(value.provenance)
        || !isRecord(value.provenance.session_message)
        || !hasStringField(value.provenance.session_message, "message_id")
        || !isRecord(value.provenance.session_message.session)
      )) break;
      return value as unknown as ThreadProjectionEvent;
    case "message":
      if (typeof value.text !== "string") break;
      if (value.side_channel !== undefined && value.side_channel !== true) break;
      if (value.tool_events !== undefined && !isRecordArray(value.tool_events)) break;
      if (value.trace_detail !== undefined && (
        !["tool_hint", "progress"].includes(String(value.kind))
        || !isProjectionTraceDetail(value.trace_detail)
      )) break;
      if (value.media_urls !== undefined && (
        !Array.isArray(value.media_urls) || !value.media_urls.every(isProjectionMedia)
      )) break;
      return value as unknown as ThreadProjectionEvent;
    case "file_edit":
      if (!Array.isArray(value.edits) || !value.edits.every(isProjectionFileEdit)) break;
      return value as unknown as ThreadProjectionEvent;
    case "delta":
    case "reasoning_delta":
      if (typeof value.text !== "string") break;
      return value as unknown as ThreadProjectionEvent;
    case "stream_end":
    case "reasoning_end":
      if (value.text !== undefined && typeof value.text !== "string") break;
      if (value.text_from_seq !== undefined && (
        !Number.isSafeInteger(value.text_from_seq) || Number(value.text_from_seq) < 0
        || !Number.isSafeInteger(value.turn_seq) || Number(value.text_from_seq) > Number(value.turn_seq)
      )) break;
      return value as unknown as ThreadProjectionEvent;
    case "context_compaction":
      if (value.context_graph !== undefined && !validatedGraphs.has(value.context_graph) && !isContextGraph(value.context_graph)) break;
      if (value.context_snapshot !== undefined && !isContextInspection(value.context_snapshot, (graph): graph is ContextGraph => validatedGraphs.has(graph) || isContextGraph(graph))) break;
      if (typeof value.compaction_id !== "string" || !value.compaction_id
        || !isCompactionPhase(value.phase)
        || (value.reason !== undefined && !isCompactionReason(value.reason))) break;
      return value as unknown as ThreadProjectionEvent;
    case "model_request": {
      if (value.context_graph !== undefined && !validatedGraphs.has(value.context_graph) && !isContextGraph(value.context_graph)) break;
      const isUsage = (usage: unknown) => isRecord(usage)
        && Object.values(usage).every((count) => typeof count === "number" && Number.isFinite(count) && count >= 0);
      if (typeof value.request_id !== "string" || !value.request_id
        || typeof value.run_id !== "string" || !value.run_id
        || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 0
        || !["started", "completed", "failed", "cancelled"].includes(String(value.phase))
        || (value.usage !== undefined && !isUsage(value.usage))
        || (value.request_usage != null && !isUsage(value.request_usage))
        || (value.round_usages !== undefined && (!Array.isArray(value.round_usages) || !value.round_usages.every(isUsage)))
        || (value.context_window_tokens !== undefined && (typeof value.context_window_tokens !== "number"
          || !Number.isFinite(value.context_window_tokens) || value.context_window_tokens < 0))) break;
      return value as unknown as ThreadProjectionEvent;
    }
    case "turn_end":
      return value as unknown as ThreadProjectionEvent;
  }
  throw new Error(`Invalid WebUI thread projection event: ${value.event}`);
}

export function parseWebuiThreadPayload(value: unknown): WebuiThreadPersistedPayload {
  if (!isRecord(value) || typeof value.schemaVersion !== "number") {
    throw new Error("Invalid WebUI thread response");
  }
  if (value.projection !== "events" || !Array.isArray(value.events)) {
    throw new Error("Invalid WebUI thread events");
  }
  if (isRecord(value.page) && value.page.history_generation != null
    && (typeof value.page.history_generation !== "string" || !value.page.history_generation)) {
    throw new Error("Invalid WebUI thread history generation");
  }
  if (isRecord(value.page) && value.page.record_range !== undefined) {
    const range = value.page.record_range;
    if (!isRecord(range) || !Number.isSafeInteger(range.turn) || Number(range.turn) < 0
      || !Number.isSafeInteger(range.start) || Number(range.start) < 0
      || !Number.isSafeInteger(range.end) || Number(range.end) <= Number(range.start)) {
      throw new Error("Invalid WebUI thread record range");
    }
  }
  if (isRecord(value.page) && value.page.recovered_answers !== undefined && typeof value.page.recovered_answers !== "boolean") {
    throw new Error("Invalid WebUI thread answer recovery");
  }
  const graphs = new Map<string, ContextGraph>();
  if (value.context_graphs !== undefined) {
    if (!isRecord(value.context_graphs)) throw new Error("Invalid context graph dictionary");
    const table = { nodes: value.context_graph_nodes, edges: value.context_graph_edges };
    if (!isContextGraph(table)) throw new Error("Invalid context graph entity table");
    const resolveIndex = <T,>(entries: readonly T[], index: unknown): T => {
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= entries.length) {
        throw new Error("Unknown context graph entity reference");
      }
      return entries[index];
    };
    for (const [key, descriptor] of Object.entries(value.context_graphs)) {
      if (!isRecord(descriptor) || !Array.isArray(descriptor.nodes) || !Array.isArray(descriptor.edges)) {
        throw new Error("Invalid context graph dictionary entry");
      }
      const nodes = descriptor.nodes.map((index: unknown) => resolveIndex(table.nodes, index));
      const paths = new Set(nodes.map((node) => node.path));
      const edges = descriptor.edges.map((index: unknown) => {
        const edge = resolveIndex(table.edges, index);
        if (!paths.has(edge.source) || !paths.has(edge.target)) throw new Error("Invalid context graph edge reference");
        return edge;
      });
      graphs.set(key, { nodes, edges });
    }
  }
  const validatedGraphs = new Set(graphs.values());
  const resolveGraph = (key: unknown): ContextGraph => {
    const graph = typeof key === "string" ? graphs.get(key) : undefined;
    if (!graph) throw new Error("Unknown context graph reference");
    return graph;
  };
  const events = value.events.map((raw) => {
    if (!isRecord(raw)) return parseThreadProjectionEvent(raw);
    const event = { ...raw };
    if (event.context_graph_ref !== undefined) {
      if (event.context_graph !== undefined) throw new Error("Ambiguous context graph reference");
      event.context_graph = resolveGraph(event.context_graph_ref);
      delete event.context_graph_ref;
    }
    if (isRecord(event.context_snapshot) && event.context_snapshot.graph_ref !== undefined) {
      if (event.context_snapshot.graph !== undefined) throw new Error("Ambiguous context graph reference");
      const { graph_ref, ...snapshot } = event.context_snapshot;
      event.context_snapshot = { ...snapshot, graph: resolveGraph(graph_ref) };
    }
    return parseThreadProjectionEvent(event, validatedGraphs);
  });
  const body: Record<string, unknown> = {
    ...value, projection: "events", events,
    read_state: parseSessionReadState(value.read_state) ?? undefined,
    read_cursor: isReadPosition(value.read_cursor) ? value.read_cursor : 0,
  };
  delete body.context_graphs;
  delete body.context_graph_nodes;
  delete body.context_graph_edges;
  return body as unknown as WebuiThreadPersistedPayload;
}

function parseWebuiThreadTraceDetailPayload(value: unknown): WebuiThreadTraceDetailPayload {
  if (
    !isRecord(value)
    || typeof value.message_id !== "string"
    || !/^history-[0-9a-f]{20}$/.test(value.message_id)
    || !Array.isArray(value.events)
  ) {
    throw new Error("Invalid WebUI thread trace detail response");
  }
  return {
    message_id: value.message_id,
    events: value.events.map((event) => parseThreadProjectionEvent(event)),
  };
}

export async function fetchWebuiThread(
  token: string,
  key: string,
  optionsOrBase?: FetchWebuiThreadOptions | string,
  base: string = "",
): Promise<WebuiThreadPersistedPayload | null> {
  const options = typeof optionsOrBase === "string" ? undefined : optionsOrBase;
  const resolvedBase = typeof optionsOrBase === "string" ? optionsOrBase : base;
  const params = new URLSearchParams();
  if (options?.limit !== undefined) params.set("limit", String(options.limit));
  if (options?.direction) params.set("direction", options.direction);
  if (options?.before) params.set("before", options.before);
  if (options?.after) params.set("after", options.after);
  params.set("include_model_requests", "1");
  params.set("context_graph_encoding", "references-v1");
  const query = params.toString();
  const suffix = query ? `?${query}` : "";
  const url = `${resolvedBase}/api/sessions/${encodeURIComponent(key)}/webui-thread${suffix}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (options?.revision) headers["If-None-Match"] = `"${options.revision}"`;
  const res = await fetchWithTimeout(url, {
    headers,
    credentials: "same-origin",
    cache: "no-store",
    signal: options?.signal,
  });
  if (res.status === 304 && options?.cached) return options.cached;
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return parseWebuiThreadPayload(await res.json());
}

export async function fetchPromptIndex(token: string, key: string, signal: AbortSignal, cached?: PromptIndex): Promise<PromptIndex> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  const query = cached?.revision ? `?since=${encodeURIComponent(cached.revision)}` : "";
  if (cached?.revision) headers["If-None-Match"] = `"${cached.revision}"`;
  const res = await fetchWithTimeout(`/api/sessions/${encodeURIComponent(key)}/webui-thread/prompts${query}`, {
    headers, credentials: "same-origin", cache: "no-store", signal,
  });
  if (res.status === 304 && cached) return cached;
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  const body: unknown = await res.json();
  if (!isRecord(body) || !Array.isArray(body.prompts)) throw new Error("Invalid prompt index");
  const replaceFrom = body.replaceFrom ?? 0;
  if (typeof replaceFrom !== "number" || !Number.isSafeInteger(replaceFrom)
    || replaceFrom < 0 || replaceFrom > (cached?.prompts.length ?? 0)
    || (body.revision != null && typeof body.revision !== "string")) throw new Error("Invalid prompt index revision");
  const prompts = body.prompts.map((item: unknown) => {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.preview !== "string"
      || typeof item.answerPreview !== "string" || typeof item.cursor !== "string" || typeof item.turnId !== "string"
      || (item.inputId !== undefined && typeof item.inputId !== "string")
      || typeof item.createdAt !== "number" || !Number.isFinite(item.createdAt)) {
      throw new Error("Invalid prompt summary");
    }
    return { id: item.id, inputId: item.inputId, preview: item.preview, answerPreview: item.answerPreview,
      cursor: item.cursor, createdAt: item.createdAt, turnId: item.turnId };
  });
  return { prompts: [...(cached?.prompts.slice(0, replaceFrom) ?? []), ...prompts],
    revision: typeof body.revision === "string" ? body.revision : undefined };
}

export async function fetchSubagentThreadTraceDetail(
  token: string,
  sessionKey: string,
  taskId: string,
  ref: string,
  base: string = "",
): Promise<WebuiThreadTraceDetailPayload> {
  const query = new URLSearchParams({ ref });
  const url = `${base}/api/sessions/${encodeURIComponent(sessionKey)}/subagents/${encodeURIComponent(taskId)}/webui-thread/trace-detail?${query}`;
  const res = await fetchWithTimeout(url, {
    headers: { Authorization: `Bearer ${token}` },
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return parseWebuiThreadTraceDetailPayload(await res.json());
}

export async function fetchWebuiThreadTraceDetail(
  token: string,
  key: string,
  ref: string,
  base: string = "",
): Promise<WebuiThreadTraceDetailPayload> {
  const query = new URLSearchParams({ ref });
  const url = `${base}/api/sessions/${encodeURIComponent(key)}/webui-thread/trace-detail?${query}`;
  const res = await fetchWithTimeout(url, {
    headers: { Authorization: `Bearer ${token}` },
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return parseWebuiThreadTraceDetailPayload(await res.json());
}
