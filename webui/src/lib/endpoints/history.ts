import { isContextGraph, isContextInspection } from "@/lib/context-graph";
import { isCompactionPhase, isCompactionReason } from "../../../../packages/client-events/notifications";
import type {
  ContextGraph, PromptIndex, ThreadProjectionEvent, WebuiThreadPersistedPayload,
  WebuiThreadTraceDetailPayload,
} from "../types";
import { ApiError, fetchUncached, sessionPath } from "./transport";

interface FetchWebuiThreadOptions {
  limit?: number;
  direction?: "latest";
  before?: string | null;
  after?: string | null;
  signal?: AbortSignal;
  revision?: string;
  cached?: WebuiThreadPersistedPayload;
}

type Row = Record<string, unknown>;

export function isRecord(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function index(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function optionalList(value: unknown, valid: (item: unknown) => boolean) {
  return value === undefined || (Array.isArray(value) && value.every(valid));
}

function isProjectionMedia(value: unknown) {
  return isRecord(value) && typeof value.url === "string" && optionalString(value.name)
    && (value.kind === undefined || ["image", "video", "file"].includes(String(value.kind)));
}

function isNamed(value: unknown): value is Row & { name: string } {
  return isRecord(value) && typeof value.name === "string";
}

function isTurnFileDiff(value: unknown) {
  if (!isRecord(value) || !index(value.added) || !index(value.deleted)) return false;
  const diff = value.diff;
  return diff === undefined || (isRecord(diff) && typeof diff.format === "string"
    && (diff.context === undefined || typeof diff.context === "number")
    && (diff.truncated === undefined || typeof diff.truncated === "boolean")
    && optionalString(diff.text));
}

function isProjectionFileEdit(value: unknown) {
  return isRecord(value)
    && typeof value.call_id === "string" && typeof value.tool === "string" && typeof value.path === "string"
    && typeof value.added === "number" && typeof value.deleted === "number"
    && (value.turn_diff == null || isTurnFileDiff(value.turn_diff))
    && ["editing", "done", "error"].includes(String(value.status));
}

function isResponseSource(value: unknown) {
  return isRecord(value) && nonempty(value.provider) && nonempty(value.model) && nonempty(value.preset)
    && (value.fallback === undefined || typeof value.fallback === "boolean");
}

function isReceipt(value: unknown) {
  return isRecord(value) && nonempty(value.turn_id) && Array.isArray(value.ranges)
    && value.ranges.every((range: unknown) => Array.isArray(range) && range.length === 2
      && index(range[0]) && index(range[1]) && range[1] >= range[0]);
}

function hasValidProjectionMetadata(value: Row) {
  const { turn_phase, source } = value;
  return optionalString(value.projection_id) && optionalString(value.turn_id)
    && optionalString(value.input_id) && optionalString(value.stream_id)
    && (value.created_at_ms === undefined || typeof value.created_at_ms === "number")
    && (value.turn_seq === undefined || typeof value.turn_seq === "number")
    && (turn_phase === undefined || ["user", "reasoning", "activity", "answer", "complete"].includes(String(turn_phase)))
    && optionalList(value.response_input_ids, id => typeof id === "string")
    && optionalList(value.response_sources, isResponseSource)
    && (source === undefined || (isRecord(source) && typeof source.kind === "string" && optionalString(source.label)))
    && optionalList(value.projection_receipts, isReceipt);
}

function isTraceDetail(value: unknown) {
  return isRecord(value) && typeof value.ref === "string" && /^\d{1,12}\.history-[0-9a-f]{20}$/.test(value.ref)
    && count(value.bytes) && count(value.traceCount) && Number.isInteger(value.traceCount);
}

function isUsage(value: unknown) {
  return isRecord(value) && Object.values(value).every(count);
}

function validProjection(value: Row, graphs: ReadonlySet<unknown>): boolean {
  switch (value.event) {
    case "user_message": {
      const { provenance } = value;
      return typeof value.text === "string" && typeof value.starts_turn === "boolean"
        && optionalList(value.media_urls, isProjectionMedia)
        && optionalList(value.cli_apps, isNamed) && optionalList(value.mcp_presets, isNamed)
        && optionalList(value.session_mentions, item => isNamed(item)
          && typeof item.session_key === "string" && typeof item.title === "string")
        && (provenance === undefined || (isRecord(provenance) && isRecord(provenance.session_message)
          && typeof provenance.session_message.message_id === "string" && isRecord(provenance.session_message.session)));
    }
    case "message":
      return typeof value.text === "string" && (value.side_channel === undefined || value.side_channel === true)
        && optionalList(value.tool_events, isRecord)
        && (value.trace_detail === undefined || (["tool_hint", "progress"].includes(String(value.kind))
          && isTraceDetail(value.trace_detail)))
        && optionalList(value.media_urls, isProjectionMedia);
    case "file_edit":
      return Array.isArray(value.edits) && value.edits.every(isProjectionFileEdit);
    case "delta":
    case "reasoning_delta":
      return typeof value.text === "string";
    case "stream_end":
    case "reasoning_end":
      return optionalString(value.text) && (value.text_from_seq === undefined
        || (index(value.text_from_seq) && index(value.turn_seq) && value.text_from_seq <= value.turn_seq));
    case "turn_end":
      return true;
    case "context_compaction":
    case "model_request": {
      const validGraph = (graph: unknown): graph is ContextGraph => graphs.has(graph) || isContextGraph(graph);
      if (value.context_graph !== undefined && !validGraph(value.context_graph)) return false;
      if (value.event === "context_compaction") {
        return (value.context_snapshot === undefined || isContextInspection(value.context_snapshot, validGraph))
          && nonempty(value.compaction_id) && isCompactionPhase(value.phase)
          && (value.reason === undefined || isCompactionReason(value.reason));
      }
      return nonempty(value.request_id) && nonempty(value.run_id) && index(value.sequence)
        && ["started", "completed", "failed", "cancelled"].includes(String(value.phase))
        && (value.usage === undefined || isUsage(value.usage))
        && (value.request_usage == null || isUsage(value.request_usage))
        && optionalList(value.round_usages, isUsage)
        && (value.context_window_tokens === undefined || count(value.context_window_tokens));
    }
    default:
      return false;
  }
}

function parseThreadProjectionEvent(value: unknown, validatedGraphs: ReadonlySet<unknown>): ThreadProjectionEvent {
  if (!isRecord(value) || typeof value.event !== "string" || typeof value.chat_id !== "string") {
    throw new Error("Invalid WebUI thread event");
  }
  if (!hasValidProjectionMetadata(value)) throw new Error("Invalid WebUI thread event metadata");
  if (!validProjection(value, validatedGraphs)) throw new Error(`Invalid WebUI thread projection event: ${value.event}`);
  return value as unknown as ThreadProjectionEvent;
}

function parseGraphs(value: Row) {
  const graphs = new Map<string, ContextGraph>();
  if (value.context_graphs === undefined) return graphs;
  if (!isRecord(value.context_graphs)) throw new Error("Invalid context graph dictionary");
  const table = { nodes: value.context_graph_nodes, edges: value.context_graph_edges };
  if (!isContextGraph(table)) throw new Error("Invalid context graph entity table");
  const resolveIndex = <T,>(entries: readonly T[], ref: unknown): T => {
    if (!index(ref) || ref >= entries.length) throw new Error("Unknown context graph entity reference");
    return entries[ref];
  };
  for (const [key, descriptor] of Object.entries(value.context_graphs)) {
    if (!isRecord(descriptor) || !Array.isArray(descriptor.nodes) || !Array.isArray(descriptor.edges)) {
      throw new Error("Invalid context graph dictionary entry");
    }
    const nodes = descriptor.nodes.map((ref: unknown) => resolveIndex(table.nodes, ref));
    const paths = new Set(nodes.map(node => node.path));
    const edges = descriptor.edges.map((ref: unknown) => {
      const edge = resolveIndex(table.edges, ref);
      if (!paths.has(edge.source) || !paths.has(edge.target)) throw new Error("Invalid context graph edge reference");
      return edge;
    });
    graphs.set(key, { nodes, edges });
  }
  return graphs;
}

export function parseWebuiThreadPayload(value: unknown): WebuiThreadPersistedPayload {
  if (!isRecord(value) || typeof value.schemaVersion !== "number") throw new Error("Invalid WebUI thread response");
  if (value.projection !== "events" || !Array.isArray(value.events)) throw new Error("Invalid WebUI thread events");
  if (isRecord(value.page)) {
    const { history_generation, record_range: range, recovered_answers } = value.page;
    if (history_generation != null && !nonempty(history_generation)) {
      throw new Error("Invalid WebUI thread history generation");
    }
    if (range !== undefined && (!isRecord(range) || !index(range.turn) || !index(range.start)
      || !index(range.end) || range.end <= range.start)) {
      throw new Error("Invalid WebUI thread record range");
    }
    if (recovered_answers !== undefined && typeof recovered_answers !== "boolean") {
      throw new Error("Invalid WebUI thread answer recovery");
    }
  }
  const graphs = parseGraphs(value);
  const validatedGraphs = new Set(graphs.values());
  const resolveGraph = (key: unknown): ContextGraph => {
    const graph = typeof key === "string" ? graphs.get(key) : undefined;
    if (!graph) throw new Error("Unknown context graph reference");
    return graph;
  };
  const events = value.events.map((raw) => {
    if (!isRecord(raw)) throw new Error("Invalid WebUI thread event");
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
  const body: Row = { ...value, projection: "events", events };
  delete body.context_graphs;
  delete body.context_graph_nodes;
  delete body.context_graph_edges;
  return body as unknown as WebuiThreadPersistedPayload;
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
  const url = `${resolvedBase}${sessionPath(key)}/webui-thread?${params}`;
  const revision = options?.revision;
  const res = await fetchUncached(url, token, options?.signal, revision && `"${revision}"`);
  if (res.status === 304 && options?.cached) return options.cached;
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return parseWebuiThreadPayload(await res.json());
}

export async function fetchPromptIndex(token: string, key: string, signal: AbortSignal, cached?: PromptIndex): Promise<PromptIndex> {
  const revision = cached?.revision;
  const query = revision ? `?since=${encodeURIComponent(revision)}` : "";
  const url = `${sessionPath(key)}/webui-thread/prompts${query}`;
  const res = await fetchUncached(url, token, signal, revision && `"${revision}"`);
  if (res.status === 304 && cached) return cached;
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  const body: unknown = await res.json();
  if (!isRecord(body) || !Array.isArray(body.prompts)) throw new Error("Invalid prompt index");
  const replaceFrom = body.replaceFrom ?? 0;
  if (!index(replaceFrom) || replaceFrom > (cached?.prompts.length ?? 0)
    || (body.revision != null && typeof body.revision !== "string")) throw new Error("Invalid prompt index revision");
  const prompts = body.prompts.map((item: unknown) => {
    if (!isRecord(item)) throw new Error("Invalid prompt summary");
    const { id, inputId, preview, answerPreview, cursor, createdAt, turnId } = item;
    if (typeof id !== "string" || typeof preview !== "string" || typeof answerPreview !== "string"
      || typeof cursor !== "string" || typeof turnId !== "string" || !optionalString(inputId)
      || typeof createdAt !== "number" || !Number.isFinite(createdAt)) {
      throw new Error("Invalid prompt summary");
    }
    return { id, inputId, preview, answerPreview, cursor, createdAt, turnId };
  });
  return { prompts: [...(cached?.prompts.slice(0, replaceFrom) ?? []), ...prompts],
    revision: typeof body.revision === "string" ? body.revision : undefined };
}

async function traceDetail(token: string, key: string, ref: string, base: string, taskId?: string): Promise<WebuiThreadTraceDetailPayload> {
  const query = new URLSearchParams({ ref });
  const url = `${base}${sessionPath(key, taskId)}/webui-thread/trace-detail?${query}`;
  const res = await fetchUncached(url, token);
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  const value: unknown = await res.json();
  if (!isRecord(value) || typeof value.message_id !== "string"
    || !/^history-[0-9a-f]{20}$/.test(value.message_id) || !Array.isArray(value.events)) {
    throw new Error("Invalid WebUI thread trace detail response");
  }
  const graphs = new Set<ContextGraph>();
  return {
    message_id: value.message_id,
    events: value.events.map(event => parseThreadProjectionEvent(event, graphs)),
  };
}

export function fetchSubagentThreadTraceDetail(token: string, sessionKey: string, taskId: string, ref: string, base = "") {
  return traceDetail(token, sessionKey, ref, base, taskId);
}

export function fetchWebuiThreadTraceDetail(token: string, key: string, ref: string, base = "") {
  return traceDetail(token, key, ref, base);
}
