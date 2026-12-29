import type { GatewayRequests } from "../../../packages/client-core/gateway-requests";
import { isCompactionPhase, isCompactionReason } from "../../../packages/client-events/notifications";
import { isContextGraph, isContextInspection } from "@/lib/context-graph";
import { collectHistoryMatches, type HistorySearchHit, type HistorySearchPage } from "./history-search";
import { fetchWithTimeout, RequestTimeoutError } from "./http";
import { normalizeSessionHandle } from "./session-handle";
import { isChannelChatAlias, isSessionKey } from "./session-identity";
import { rememberAutomations, settingsRevisits } from "./settings-revisits";
import { isSubagentTask } from "./subagent-tasks";
import type * as T from "./types";
export { HISTORY_SEARCH_LIMIT, type HistorySearchHit, type SearchMessageTarget } from "./history-search";
const API_MUTATION_TIMEOUT_MS = 20_000;
const PACKAGE_MUTATION_TIMEOUT_MS = 150_000;
type Row = Record<string, unknown>;
type Instance = { instanceId?: string };
type ChannelValues = Record<string, string | null>;
type McpValues = Record<string, string>;
export type WebUIMutationTransport = Pick<GatewayRequests, "requestMutation">;
type Tx = WebUIMutationTransport;
export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "ApiError";
  }
}
export function isRequestTimeout(cause: unknown): boolean {
  return cause instanceof RequestTimeoutError
    || (cause instanceof ApiError && (cause.status === 408 || cause.status === 504));
}
const isRecord = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const optStr = (v: unknown): v is string | undefined => v === undefined || isStr(v);
const optNum = (v: unknown) => v === undefined || isNum(v);
const optBool = (v: unknown) => v === undefined || isBool(v);
const nonempty = (v: unknown): v is string => isStr(v) && v.length > 0;
const index = (v: unknown): v is number => isNum(v) && Number.isSafeInteger(v) && v >= 0;
const count = (v: unknown): v is number => isNum(v) && Number.isFinite(v) && v >= 0;
const optList = (v: unknown, valid: (item: unknown) => boolean) =>
  v === undefined || (Array.isArray(v) && v.every(valid));
const oneOf = (v: unknown, values: readonly string[]) => values.includes(String(v));
const hasStrings = (row: Row, ...keys: string[]) => keys.every(k => isStr(row[k]));
const isNamed = (v: unknown): v is Row & { name: string } => isRecord(v) && isStr(v.name);
const isUsage = (v: unknown) => isRecord(v) && Object.values(v).every(count);
const instance = ({ instanceId }: Instance = {}) => (instanceId ? { instance_id: instanceId } : {});
const sessionPath = (key: string, taskId?: string) => {
  const path = `/api/sessions/${encodeURIComponent(key)}`;
  return taskId === undefined ? path : `${path}/subagents/${encodeURIComponent(taskId)}`;
};
async function fetchUncached<R>(
  url: string, token: string,
  opts: { signal?: AbortSignal; etag?: string; cached?: R; notFound?: R } = {},
  parse?: (data: unknown) => R,
): Promise<R> {
  const { signal, etag, cached, notFound } = opts;
  const res = await fetchWithTimeout(url, {
    headers: { Authorization: `Bearer ${token}`, ...(etag ? { "If-None-Match": etag } : {}) },
    credentials: "same-origin", cache: "no-store", signal,
  });
  if (res.status === 304 && cached !== undefined) return cached;
  if (res.status === 404 && notFound !== undefined) return notFound;
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  const data: unknown = await res.json();
  return parse ? parse(data) : data as R;
}
async function request<R>(url: string, token: string, init?: RequestInit, timeoutMs?: number): Promise<R> {
  const res = await fetchWithTimeout(url, {
    ...(init ?? {}),
    headers: { ...(init?.headers ?? {}), Authorization: `Bearer ${token}` },
    credentials: "same-origin",
  }, timeoutMs);
  if (!res.ok) {
    const text = typeof res.text === "function" ? (await res.text()).trim() : "";
    let message = text;
    if (text.startsWith("{")) {
      try {
        const payload: unknown = JSON.parse(text);
        const err = isRecord(payload) ? payload.error : undefined;
        if (isStr(err) && err.trim()) message = err.trim();
      } catch { /* Preserve non-JSON error bodies exactly as returned by the gateway. */ }
    }
    throw new ApiError(res.status, message || `HTTP ${res.status}`);
  }
  const contentType = res.headers?.get?.("content-type") ?? "";
  if (contentType && !contentType.toLowerCase().includes("application/json")) {
    const text = typeof res.text === "function" ? await res.text() : "";
    const isHtml = text.trimStart().toLowerCase().startsWith("<!doctype");
    throw new ApiError(res.status, isHtml
      ? "Gateway returned WebUI HTML instead of JSON. Restart nanobot gateway and try again."
      : "Gateway returned a non-JSON response.");
  }
  return (await res.json()) as R;
}
const postJson = <R>(url: string, token: string, body: unknown, init?: RequestInit) =>
  request<R>(url, token, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ...init,
  });
const get = <R>(path: string) => (token: string, base = "") => request<R>(`${base}${path}`, token);
const resGet = <R, A extends unknown[]>(url: (...args: A) => string) =>
  async (token: string, ...args: A) => request<R>(url(...args), token);
const idGet = <R>(path: string) => resGet<R, [id: string]>(id => `${path}?id=${encodeURIComponent(id)}`);
// Only send explicitly selected settings. False, zero and null are meaningful updates.
function optionalFields<S extends object>(source: S, ...keys: (keyof S & string)[]) {
  const payload: Row = {};
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) payload[key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)] = value;
  }
  return payload;
}
async function mutation<R>(tx: Tx, action: string, payload: Row = {}, timeoutMs = API_MUTATION_TIMEOUT_MS): Promise<R> {
  try {
    return await tx.requestMutation<R>(action, payload, timeoutMs);
  } catch (reason) {
    const status = typeof reason === "object" && reason !== null && "status" in reason && isNum(reason.status)
      ? reason.status : 500;
    throw new ApiError(status, reason instanceof Error ? reason.message : "WebUI mutation failed");
  }
}
// Keep the async boundary of the public endpoints, including payload construction errors.
const mut = <R, A extends unknown[] = []>(action: string, payload: (...a: A) => Row = () => ({}), ms?: number) =>
  async (tx: Tx, ...args: A) => mutation<R>(tx, action, payload(...args), ms);
const keyMut = <R, V = string>(action: string, key: string, extra?: Row, ms?: number) =>
  mut<R, [value: V]>(action, value => ({ [key]: value, ...extra }), ms);
const spreadMut = <R, V extends object>(action: string) => mut<R, [update: V]>(action, update => ({ ...update }) as Row);
const snakeMut = <V extends object>(action: string, ...keys: (keyof V & string)[]) =>
  mut<T.SettingsPayload, [update: V]>(action, update => optionalFields(update, ...keys));
const lifecycles = new Set<T.SlashCommandLifecycle>([
  "side_channel", "finalize_active_turn", "stop_active_turn", "agent_turn", "agent_turn_with_args",
]);
type CommandRow = Pick<T.SlashCommand, "command" | "title" | "description" | "icon"> & {
  arg_hint?: string; lifecycle?: unknown; accepts_args?: unknown;
};
export async function listSlashCommands(token: string): Promise<T.SlashCommand[]> {
  const { commands } = await request<{ commands: CommandRow[] }>("/api/commands", token);
  return commands.flatMap(({ command, title, description, icon, arg_hint, lifecycle, accepts_args }) =>
    isStr(lifecycle) && lifecycles.has(lifecycle as T.SlashCommandLifecycle)
      ? [{ command, title, description, icon, argHint: arg_hint ?? "",
          lifecycle: lifecycle as T.SlashCommandLifecycle, acceptsArgs: accepts_args === true }]
      : []);
}
function compactMcpValues(values: Row) {
  const payload: Row = {};
  for (const [key, raw] of Object.entries(values)) {
    const value = isStr(raw) ? raw.trim() : raw;
    if (value != null && value !== "") payload[key] = value;
  }
  return payload;
}
export const fetchMcpPresets = /*#__PURE__*/ get<T.McpPresetsPayload>("/api/settings/mcp-presets");
export const startMcpOAuth = /*#__PURE__*/ mut<T.McpOAuthFlowPayload, [name: string, reset?: boolean, values?: McpValues]>(
  "settings.mcp.oauth_start", (name, reset, values) => ({ ...values, name, ...(reset ? { reset: true } : {}) }), 30_000,
);
export const fetchMcpOAuthStatus = /*#__PURE__*/ resGet<T.McpOAuthFlowPayload, [flowId: string]>(
  flowId => `/api/settings/mcp-oauth/status?${new URLSearchParams({ flow_id: flowId })}`,
);
export const completeMcpOAuth = /*#__PURE__*/ mut<T.McpOAuthFlowPayload, [flowId: string, callbackUrl: string]>(
  "settings.mcp.oauth_complete", (flowId, callbackUrl) => ({ flow_id: flowId, callback_url: callbackUrl }),
);
export const cancelMcpOAuth = /*#__PURE__*/ keyMut<T.McpOAuthFlowPayload>("settings.mcp.oauth_cancel", "flow_id");
export async function runMcpPresetAction(tx: Tx, action: T.McpPresetAction, name: string, values: McpValues = {}): Promise<T.McpPresetsPayload> {
  return mutation(tx, `settings.mcp.${action}`, { name, ...compactMcpValues(values) });
}
export const saveCustomMcpServer = /*#__PURE__*/ mut<T.McpPresetsPayload, [values: McpValues]>(
  "settings.mcp.custom", compactMcpValues,
);
export const importMcpConfig = /*#__PURE__*/ keyMut<T.McpPresetsPayload>("settings.mcp.import", "config");
export const updateMcpServerTools = /*#__PURE__*/ mut<T.McpPresetsPayload, [name: string, enabledTools: string[]]>(
  "settings.mcp.tools", (name, enabledTools) => ({ name, enabled_tools: enabledTools }),
);
export function searchSessionHistory(
  token: string, query: string, scope: string[] | { chatId: string; messageCursor?: string },
  signal: AbortSignal, onProgress?: (matches: readonly HistorySearchHit[]) => void,
): Promise<HistorySearchPage> {
  const read = (batch: { chatIds: string[]; channelCursor?: string; mode?: "messages"; messageCursor?: string }) =>
    postJson<HistorySearchPage>("/api/session-search", token, { query, ...batch }, { signal });
  if (!Array.isArray(scope)) {
    return read({ chatIds: [scope.chatId], mode: "messages", messageCursor: scope.messageCursor });
  }
  return collectHistoryMatches(scope, signal, read, onProgress);
}
export async function fetchWorkbenchKeys(token: string): Promise<string[]> {
  const { keys } = await request<{ keys: unknown }>("/api/sessions?view=workbench-keys", token);
  if (!Array.isArray(keys) || !keys.every(isStr)) throw new Error("Invalid workbench key list");
  return keys;
}
// Channel comes from the key; the client supplies missing chat IDs and previews.
type SessionRow = T.WireFields<
  Omit<T.ChatSummary, "channel" | "chatId" | "preview"> & Partial<Pick<T.ChatSummary, "chatId" | "preview">>
>;
export async function listSessions(token: string, archived?: boolean): Promise<T.ChatSummary[]> {
  const url = archived === undefined ? "/api/sessions" : `/api/sessions?archived=${archived}`;
  const { sessions } = await request<{ sessions: SessionRow[] }>(url, token);
  return sessions.flatMap((s): T.ChatSummary[] => {
    if (!isStr(s.key) || !isSessionKey(s.key)) return [];
    const sep = s.key.indexOf(":");
    const channel = s.key.slice(0, sep);
    const channelSession = s.kind === "channel";
    if (channelSession ? channel === "websocket" : channel !== "websocket") return [];
    const chatId = channelSession ? s.chat_id : s.key.slice(sep + 1);
    if (!chatId || (channelSession && !isChannelChatAlias(chatId))) return [];
    return [{
      key: s.key,
      ...(channelSession ? { kind: "channel" as const, channelPlatformEnabled: s.channel_platform_enabled } : {}),
      archived: s.archived === true, channel, chatId, createdAt: s.created_at, updatedAt: s.updated_at,
      title: s.title ?? "", preview: s.preview ?? "", modelPreset: s.model_preset ?? null,
      modelOptions: s.model_options ?? { reasoning_effort: null, codex_fast_mode: null },
      runStartedAt: s.run_started_at ?? null, recoveryState: channelSession ? null : s.recovery_state ?? null,
      workspaceScope: s.workspace_scope ?? null, projectLocked: channelSession || (s.project_locked ?? true),
      handle: normalizeSessionHandle(s.handle, channelSession),
      parentSessionKey: nonempty(s.parent_session_key) ? s.parent_session_key : null,
      parentHandle: nonempty(s.parent_handle) ? s.parent_handle : null,
    }];
  });
}
export async function deleteSession(tx: Tx, key: string, options?: { confirmedAutomationIds?: string[] }): Promise<T.SessionDeleteResult> {
  const confirmed = options?.confirmedAutomationIds;
  const result = await mutation<T.SessionDeleteResult>(tx, "session.delete", {
    key, ...(confirmed?.length ? { confirmed_automation_ids: confirmed } : {}),
  });
  if (confirmed?.length && result.deleted) {
    delete settingsRevisits(tx).automations;
    notifyAutomationBindingsChanged();
  }
  return result;
}
export const fetchWorkspaces = /*#__PURE__*/ resGet<T.WorkspacesPayload, [options?: { locations?: boolean }]>(
  ({ locations = false } = {}) => `/api/workspaces${locations ? "?locations=1" : ""}`,
);
export const fetchWorkspaceDirectories = /*#__PURE__*/ resGet<T.WorkspaceDirectoriesPayload, [
  path: string, query: string, showHidden: boolean, allowPartial?: boolean,
]>((path, q, showHidden, allowPartial) => `/api/workspaces/directories?${new URLSearchParams({
  path, q, hidden: showHidden ? "1" : "0", partial: allowPartial ? "1" : "0",
})}`);
export const fetchSidebarState = /*#__PURE__*/ get<T.SidebarStatePayload>("/api/webui/sidebar-state");
export async function fetchSubagentTasks(token: string, sessionKey: string): Promise<T.SubagentTasksPayload> {
  const payload = await request<unknown>(`${sessionPath(sessionKey)}/subagents`, token, { cache: "no-store" });
  if (!isRecord(payload) || !Array.isArray(payload.tasks) || !payload.tasks.every(isSubagentTask)
    || new Set(payload.tasks.map(t => t.task_id)).size !== payload.tasks.length) {
    throw new Error("Invalid subagent tasks response");
  }
  return { tasks: payload.tasks };
}
export async function fetchSubagentThread(token: string, sessionKey: string, taskId: string, signal?: AbortSignal): Promise<T.WebuiThreadPersistedPayload> {
  return parseWebuiThreadPayload(await request<unknown>(
    `${sessionPath(sessionKey, taskId)}/webui-thread`, token, { signal, cache: "no-store" },
  ));
}
const taskAction = (tx: Tx, action: "promote" | "cancel", sessionKey: string, taskId: string) =>
  mutation<unknown>(tx, `subagent.${action}`, { session_key: sessionKey, task_id: taskId });
export async function promoteSubagentTask(tx: Tx, sessionKey: string, taskId: string): Promise<T.PromotedSubagentChat> {
  const res = await taskAction(tx, "promote", sessionKey, taskId);
  if (!isRecord(res) || !nonempty(res.chat_id) || !nonempty(res.session_key) || !isStr(res.parent_session_key)
    || !isSubagentTask(res.task) || res.task.task_id !== taskId) {
    throw new Error("Invalid subagent promotion response");
  }
  return res as unknown as T.PromotedSubagentChat;
}
export async function cancelSubagentTask(tx: Tx, sessionKey: string, taskId: string): Promise<T.SubagentTaskSnapshot> {
  const body = await taskAction(tx, "cancel", sessionKey, taskId);
  const task = isRecord(body) ? body.task : body;
  if (!isSubagentTask(task) || task.task_id !== taskId) throw new Error("Invalid subagent cancellation response");
  return task;
}
interface FetchWebuiThreadOptions {
  limit?: number; direction?: "latest"; before?: string | null; after?: string | null;
  signal?: AbortSignal; revision?: string; cached?: T.WebuiThreadPersistedPayload;
}
const isProjectionMedia = (v: unknown) => isRecord(v) && isStr(v.url) && optStr(v.name)
  && (v.kind === undefined || oneOf(v.kind, ["image", "video", "file"]));
const isTurnFileDiff = (v: unknown) => isRecord(v) && index(v.added) && index(v.deleted) && (
  v.diff === undefined || (isRecord(v.diff) && isStr(v.diff.format) && optNum(v.diff.context)
    && optBool(v.diff.truncated) && optStr(v.diff.text)));
const isProjectionFileEdit = (v: unknown) => isRecord(v) && hasStrings(v, "call_id", "tool", "path")
  && isNum(v.added) && isNum(v.deleted) && (v.turn_diff == null || isTurnFileDiff(v.turn_diff))
  && oneOf(v.status, ["editing", "done", "error"]);
const isResponseSource = (v: unknown) => isRecord(v) && ["provider", "model", "preset"].every(k => nonempty(v[k])) && optBool(v.fallback);
const isReceipt = (v: unknown) => isRecord(v) && nonempty(v.turn_id) && Array.isArray(v.ranges)
  && v.ranges.every((r: unknown) => Array.isArray(r) && r.length === 2 && index(r[0]) && index(r[1]) && r[1] >= r[0]);
const isTraceDetail = (v: unknown) => isRecord(v) && isStr(v.ref) && /^\d{1,12}\.history-[0-9a-f]{20}$/.test(v.ref) && count(v.bytes) && count(v.traceCount)
  && Number.isInteger(v.traceCount);
const hasValidProjectionMetadata = (v: Row) =>
  ["projection_id", "turn_id", "input_id", "stream_id"].every(k => optStr(v[k]))
  && ["created_at_ms", "turn_seq"].every(k => optNum(v[k]))
  && (v.turn_phase === undefined || oneOf(v.turn_phase, ["user", "reasoning", "activity", "answer", "complete"]))
  && optList(v.response_input_ids, isStr) && optList(v.response_sources, isResponseSource)
  && (v.source === undefined || (isRecord(v.source) && isStr(v.source.kind) && optStr(v.source.label)))
  && optList(v.projection_receipts, isReceipt);
function validProjection(v: Row, graphs: ReadonlySet<unknown>): boolean {
  switch (v.event) {
    case "user_message":
      return isStr(v.text) && isBool(v.starts_turn) && optList(v.media_urls, isProjectionMedia)
        && optList(v.cli_apps, isNamed) && optList(v.mcp_presets, isNamed)
        && optList(v.session_mentions, item => isNamed(item) && hasStrings(item, "session_key", "title"))
        && (v.provenance === undefined || (isRecord(v.provenance) && isRecord(v.provenance.session_message)
          && isStr(v.provenance.session_message.message_id) && isRecord(v.provenance.session_message.session)));
    case "message":
      return isStr(v.text) && (v.side_channel === undefined || v.side_channel === true)
        && optList(v.tool_events, isRecord) && optList(v.media_urls, isProjectionMedia)
        && (v.trace_detail === undefined || (oneOf(v.kind, ["tool_hint", "progress"]) && isTraceDetail(v.trace_detail)));
    case "file_edit":
      return Array.isArray(v.edits) && v.edits.every(isProjectionFileEdit);
    case "delta":
    case "reasoning_delta":
      return isStr(v.text);
    case "stream_end":
    case "reasoning_end":
      return optStr(v.text) && (v.text_from_seq === undefined
        || (index(v.text_from_seq) && index(v.turn_seq) && v.text_from_seq <= v.turn_seq));
    case "turn_end":
      return true;
    case "context_compaction":
    case "model_request": {
      const validGraph = (g: unknown): g is T.ContextGraph => graphs.has(g) || isContextGraph(g);
      if (v.context_graph !== undefined && !validGraph(v.context_graph)) return false;
      if (v.event === "context_compaction") {
        return (v.context_snapshot === undefined || isContextInspection(v.context_snapshot, validGraph))
          && nonempty(v.compaction_id) && isCompactionPhase(v.phase)
          && (v.reason === undefined || isCompactionReason(v.reason));
      }
      return nonempty(v.request_id) && nonempty(v.run_id) && index(v.sequence)
        && oneOf(v.phase, ["started", "completed", "failed", "cancelled"])
        && (v.usage === undefined || isUsage(v.usage)) && (v.request_usage == null || isUsage(v.request_usage))
        && optList(v.round_usages, isUsage) && (v.context_window_tokens === undefined || count(v.context_window_tokens));
    }
    default:
      return false;
  }
}
function parseThreadProjectionEvent(value: unknown, validatedGraphs: ReadonlySet<unknown>): T.ThreadProjectionEvent {
  if (!isRecord(value) || !hasStrings(value, "event", "chat_id")) throw new Error("Invalid WebUI thread event");
  if (!hasValidProjectionMetadata(value)) throw new Error("Invalid WebUI thread event metadata");
  if (!validProjection(value, validatedGraphs)) throw new Error(`Invalid WebUI thread projection event: ${value.event}`);
  return value as unknown as T.ThreadProjectionEvent;
}
function parseGraphs(value: Row) {
  const graphs = new Map<string, T.ContextGraph>();
  if (value.context_graphs === undefined) return graphs;
  if (!isRecord(value.context_graphs)) throw new Error("Invalid context graph dictionary");
  const table = { nodes: value.context_graph_nodes, edges: value.context_graph_edges };
  if (!isContextGraph(table)) throw new Error("Invalid context graph entity table");
  const resolveIndex = <E,>(entries: readonly E[], ref: unknown): E => {
    if (!index(ref) || ref >= entries.length) throw new Error("Unknown context graph entity reference");
    return entries[ref];
  };
  for (const [key, desc] of Object.entries(value.context_graphs)) {
    if (!isRecord(desc) || !Array.isArray(desc.nodes) || !Array.isArray(desc.edges)) {
      throw new Error("Invalid context graph dictionary entry");
    }
    const nodes = desc.nodes.map((ref: unknown) => resolveIndex(table.nodes, ref));
    const paths = new Set(nodes.map(node => node.path));
    const edges = desc.edges.map((ref: unknown) => {
      const edge = resolveIndex(table.edges, ref);
      if (!paths.has(edge.source) || !paths.has(edge.target)) throw new Error("Invalid context graph edge reference");
      return edge;
    });
    graphs.set(key, { nodes, edges });
  }
  return graphs;
}
export function parseWebuiThreadPayload(value: unknown): T.WebuiThreadPersistedPayload {
  if (!isRecord(value) || !isNum(value.schemaVersion)) throw new Error("Invalid WebUI thread response");
  if (value.projection !== "events" || !Array.isArray(value.events)) throw new Error("Invalid WebUI thread events");
  if (isRecord(value.page)) {
    const { history_generation, record_range: r, recovered_answers } = value.page;
    if (history_generation != null && !nonempty(history_generation)) throw new Error("Invalid WebUI thread history generation");
    if (r !== undefined && (!isRecord(r) || !index(r.turn) || !index(r.start) || !index(r.end) || r.end <= r.start)) {
      throw new Error("Invalid WebUI thread record range");
    }
    if (!optBool(recovered_answers)) throw new Error("Invalid WebUI thread answer recovery");
  }
  const graphs = parseGraphs(value);
  const validatedGraphs = new Set(graphs.values());
  const resolveGraph = (key: unknown, existing: unknown): T.ContextGraph => {
    if (existing !== undefined) throw new Error("Ambiguous context graph reference");
    const graph = isStr(key) ? graphs.get(key) : undefined;
    if (!graph) throw new Error("Unknown context graph reference");
    return graph;
  };
  const events = value.events.map(raw => {
    if (!isRecord(raw)) throw new Error("Invalid WebUI thread event");
    const event = { ...raw };
    if (event.context_graph_ref !== undefined) {
      event.context_graph = resolveGraph(event.context_graph_ref, event.context_graph);
      delete event.context_graph_ref;
    }
    if (isRecord(event.context_snapshot) && event.context_snapshot.graph_ref !== undefined) {
      const { graph_ref, ...snapshot } = event.context_snapshot;
      event.context_snapshot = { ...snapshot, graph: resolveGraph(graph_ref, snapshot.graph) };
    }
    return parseThreadProjectionEvent(event, validatedGraphs);
  });
  const body: Row = { ...value, projection: "events", events };
  delete body.context_graphs;
  delete body.context_graph_nodes;
  delete body.context_graph_edges;
  return body as unknown as T.WebuiThreadPersistedPayload;
}
export async function fetchWebuiThread(token: string, key: string, options?: FetchWebuiThreadOptions): Promise<T.WebuiThreadPersistedPayload | null> {
  const params = new URLSearchParams();
  for (const [k, v] of [
    ["limit", options?.limit], ["direction", options?.direction],
    ["before", options?.before], ["after", options?.after],
  ] as const) {
    if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
  }
  params.set("include_model_requests", "1");
  params.set("context_graph_encoding", "references-v1");
  const revision = options?.revision;
  return fetchUncached<T.WebuiThreadPersistedPayload | null>(
    `${sessionPath(key)}/webui-thread?${params}`, token,
    { signal: options?.signal, etag: revision && `"${revision}"`, cached: options?.cached, notFound: null },
    parseWebuiThreadPayload,
  );
}
export async function fetchPromptIndex(token: string, key: string, signal: AbortSignal, cached?: T.PromptIndex): Promise<T.PromptIndex> {
  const revision = cached?.revision;
  const url = `${sessionPath(key)}/webui-thread/prompts${revision ? `?since=${encodeURIComponent(revision)}` : ""}`;
  return fetchUncached(url, token, { signal, etag: revision && `"${revision}"`, cached }, body => {
    if (!isRecord(body) || !Array.isArray(body.prompts)) throw new Error("Invalid prompt index");
    const replaceFrom = body.replaceFrom ?? 0;
    if (!index(replaceFrom) || replaceFrom > (cached?.prompts.length ?? 0)
      || (body.revision != null && !isStr(body.revision))) throw new Error("Invalid prompt index revision");
    const prompts = body.prompts.map((item: unknown) => {
      if (!isRecord(item) || !hasStrings(item, "id", "preview", "answerPreview", "cursor", "turnId")
        || !optStr(item.inputId) || !isNum(item.createdAt) || !Number.isFinite(item.createdAt)) {
        throw new Error("Invalid prompt summary");
      }
      return {
        id: item.id as string, inputId: item.inputId, preview: item.preview as string,
        answerPreview: item.answerPreview as string, cursor: item.cursor as string,
        createdAt: item.createdAt, turnId: item.turnId as string,
      };
    });
    return {
      prompts: [...(cached?.prompts.slice(0, replaceFrom) ?? []), ...prompts],
      revision: isStr(body.revision) ? body.revision : undefined,
    };
  });
}
function traceDetail(token: string, key: string, ref: string, taskId?: string): Promise<T.WebuiThreadTraceDetailPayload> {
  const url = `${sessionPath(key, taskId)}/webui-thread/trace-detail?${new URLSearchParams({ ref })}`;
  return fetchUncached(url, token, {}, value => {
    if (!isRecord(value) || !isStr(value.message_id) || !/^history-[0-9a-f]{20}$/.test(value.message_id)
      || !Array.isArray(value.events)) throw new Error("Invalid WebUI thread trace detail response");
    const graphs = new Set<T.ContextGraph>();
    return { message_id: value.message_id, events: value.events.map(e => parseThreadProjectionEvent(e, graphs)) };
  });
}
export const fetchSubagentThreadTraceDetail = (token: string, sessionKey: string, taskId: string, ref: string) =>
  traceDetail(token, sessionKey, ref, taskId);
export const fetchWebuiThreadTraceDetail = (token: string, key: string, ref: string) => traceDetail(token, key, ref);
export interface LinkPreviewData { title: string; description: string; domain: string; image: string | null; }
export const fetchLinkPreview = (token: string, url: string): Promise<LinkPreviewData | null> =>
  postJson("/api/link-preview", token, { url }, { cache: "no-store" });
function filePreview<R>(token: string, key: string, path: string, mode?: "metadata" | "probe") {
  const query = new URLSearchParams({ path, ...(mode ? { [mode]: "1" } : {}) });
  return request<R>(`${sessionPath(key)}/file-preview?${query}`, token, { cache: "no-store" });
}
export const fetchFilePreview = (token: string, key: string, path: string) =>
  filePreview<T.FilePreviewPayload>(token, key, path);
export const fetchFileReferenceMetadata = (token: string, key: string, path: string) =>
  filePreview<T.FileReferenceMetadata>(token, key, path, "metadata");
export async function fetchFilePreviewAvailability(token: string, key: string, path: string) {
  return (await filePreview<{ available?: boolean }>(token, key, path, "probe")).available !== false;
}
export const AUTOMATION_BINDINGS_CHANGED = "nanobot:automation-bindings-changed";
const notifyAutomationBindingsChanged = () => window.dispatchEvent(new Event(AUTOMATION_BINDINGS_CHANGED));
export const fetchSessionAutomations = /*#__PURE__*/ resGet<T.SessionAutomationsPayload, [key: string]>(
  key => `${sessionPath(key)}/automations`,
);
export const fetchAutomations = /*#__PURE__*/ get<T.AutomationsPayload>("/api/webui/automations");
export async function fetchSessionAutomationCounts(token: string, signal: AbortSignal): Promise<ReadonlyMap<string, number>> {
  const { counts } = await request<{ counts: Record<string, number> }>(
    "/api/webui/automations/counts", token, { signal, cache: "no-store" },
  );
  return new Map(Object.entries(counts));
}
export const fetchAutomationChats = (token: string, id: string, signal?: AbortSignal): Promise<T.AutomationChatsPayload> =>
  request(`/api/webui/automations/chats?id=${encodeURIComponent(id)}`, token, { signal });
export const fetchAutomationRunResult = (
  token: string, id: string, runAtMs: number, kind: "cron" | "local_trigger", signal?: AbortSignal,
): Promise<{ response: string | null }> =>
  request(`/api/webui/automations/result?${new URLSearchParams({ id, run_at_ms: String(runAtMs), kind })}`, token, { signal });
async function automationMut(tx: Tx, action: string, payload: Row, notify = false): Promise<T.AutomationsPayload> {
  const result = await mutation<T.AutomationsPayload>(tx, `automation.${action}`, payload);
  if (notify) notifyAutomationBindingsChanged();
  return rememberAutomations(tx, result);
}
export const changeAutomationChat = (tx: Tx, id: string, values: T.AutomationChatUpdate) =>
  automationMut(tx, "change_chat", { id, values }, true);
export const runAutomationAction = (tx: Tx, action: "enable" | "disable" | "delete" | "run", id: string) =>
  automationMut(tx, action, { id }, action === "delete");
export const updateAutomation = (tx: Tx, id: string, values: T.AutomationUpdatePayload) =>
  automationMut(tx, "update", { id, values });
const skills = "/api/webui/skills";
export const fetchSkills = /*#__PURE__*/ get<T.SkillsPayload>(skills);
export const fetchSkillDetail = /*#__PURE__*/ resGet<T.SkillDetail, [name: string]>(
  name => `${skills}/${encodeURIComponent(name)}`,
);
export const updateSkillEnabled = /*#__PURE__*/ mut<T.SkillActionPayload, [name: string, enabled: boolean]>(
  "skill.update", (name, enabled) => ({ name, enabled }),
);
export const deleteSkill = /*#__PURE__*/ keyMut<T.SkillActionPayload>("skill.delete", "name");
export const searchMarketplaceSkills = /*#__PURE__*/ resGet<T.SkillsSearchPayload, [query: string, provider?: T.MarketplaceProvider]>(
  (q, provider = "all") => `${skills}/search?${new URLSearchParams({ q, provider })}`,
);
export const fetchTrendingMarketplaceSkills = /*#__PURE__*/ resGet<T.SkillsTrendingPayload, [provider?: T.MarketplaceProvider]>(
  (provider = "all") => `${skills}/trending?${new URLSearchParams({ provider })}`,
);
export const fetchMarketplaceSkillTrends = /*#__PURE__*/ resGet<T.SkillsTrendsPayload, [skillIds: string[]]>(
  skillIds => `${skills}/trends?${new URLSearchParams(skillIds.map(id => ["id", id]))}`,
);
export const installMarketplaceSkill = /*#__PURE__*/ mut<T.SkillInstallPayload, [
  provider: Exclude<T.MarketplaceProvider, "all">, source: string, skill: string, version?: string,
]>(
  "skill.install",
  (provider, source, skill, version) => ({ provider, source, skill, ...(version ? { version } : {}) }),
  PACKAGE_MUTATION_TIMEOUT_MS,
);
const settingsReads = new WeakMap<Tx, Map<string, Promise<T.SettingsPayload>>>();
export function fetchSettings(token: string, base: string = "", scope?: Tx): Promise<T.SettingsPayload> {
  const load = () => request<T.SettingsPayload>(`${base}/api/settings`, token);
  if (!scope) return load();
  const reads = settingsReads.get(scope) ?? settingsReads.set(scope, new Map()).get(scope)!;
  const key = JSON.stringify([base, token]);
  const pending = reads.get(key);
  if (pending) return pending;
  const read = load().finally(() => reads.delete(key));
  reads.set(key, read);
  return read;
}
export const stopGatewayInstance = /*#__PURE__*/ mut<{ status: "stopping" }>("gateway.stop");
type Usage = NonNullable<T.SettingsPayload["usage"]>;
export function fetchSettingsUsage(
  token: string, options: { details?: boolean; cached?: Usage; signal?: AbortSignal } = {},
): Promise<Usage> {
  const revision = options.cached?.revision;
  return fetchUncached<Usage>(
    `/api/settings/usage${options.details ? "?details=true" : ""}`, token,
    { signal: options.signal, etag: revision && `W/"${revision}"`, cached: options.cached },
  );
}
export const updateWebSearchSettings = /*#__PURE__*/ snakeMut<T.WebSearchSettingsUpdate>(
  "settings.web_search.update", "provider", "apiKey", "baseUrl", "maxResults", "timeout", "useJinaReader",
);
export const updateNetworkSafetySettings = /*#__PURE__*/ snakeMut<T.NetworkSafetySettingsUpdate>(
  "settings.network_safety.update", "webuiAllowLocalServiceAccess", "webuiDefaultAccessMode",
);
export const updateImageGenerationSettings = /*#__PURE__*/ snakeMut<T.ImageGenerationSettingsUpdate>(
  "settings.image_generation.update", "enabled", "provider", "model",
  "defaultAspectRatio", "defaultImageSize", "maxImagesPerTurn", "extraHeaders", "extraBody",
);
export const updateTranscriptionSettings = /*#__PURE__*/ snakeMut<T.TranscriptionSettingsUpdate>(
  "settings.transcription.update", "enabled", "provider", "model", "language", "maxDurationSec", "maxUploadMb",
);
export const updateRuntimeConfigSettings = /*#__PURE__*/ keyMut<T.SettingsPayload, Record<string, T.RuntimeConfigValue>>(
  "settings.runtime_config.update", "values",
);
export const checkSandboxSettings = /*#__PURE__*/ mut<{ sandbox: T.SandboxCheck }>("settings.sandbox.check");
export const starPromptAction = (tx: Tx, action: "claim" | "dismiss"): Promise<{ show: boolean }> =>
  mutation(tx, `star_prompt.${action}`);
export type UpdateChannel = "stable" | "preview";
interface ChannelRevision { channel: UpdateChannel; revision: number; }
export interface ReleaseStatus extends ChannelRevision {
  currentVersion: string;
  state: "available" | "current" | "ahead" | "waiting_stable" | "withdrawn" | "unavailable" | "publishing" | "unsupported";
}
interface VersionCheckResult {
  installation_method?: UpdateMethod | null; releaseStatus?: ReleaseStatus; can_change_channel?: boolean;
  updateAvailable: { currentVersion: string; latestVersion: string; pypiUrl?: string; releaseUrl?: string } | null;
}
export const UPDATE_METHODS = ["managed", "uv", "pipx", "pip", "source", "container", "system", "application"] as const;
export type UpdateMethod = (typeof UPDATE_METHODS)[number];
export const hasInteractiveUpdateDialog = (method?: UpdateMethod | null): boolean =>
  method == null || method === "managed" || method === "uv" || method === "pipx" || method === "pip";
export interface UpdateGuide {
  method: UpdateMethod; host: string; environment: string; update_command: string | null;
  reason: "registry" | "preview" | "policy" | "extras" | "manager" | "source" | "container" | "system" | "application" | "review" | "restart";
}
interface UpdateTarget {
  id: string; installation_id: string; running_version: string; target_version: string; automatic_recovery?: boolean;
}
interface UpdateReview extends UpdateTarget {
  host: string; channel?: UpdateChannel; action: "upgrade" | "downgrade" | "restart" | "none";
  validity: "current" | "expired" | "installation_changed" | "profiles_changed" | "channel_changed";
  execution_blocked_reason: string | null; guide?: UpdateGuide | null;
  profiles: { id: string; workspace: string; reviewed_state: string; stop: boolean; restart: boolean }[];
}
export interface UpdateReviewResponse { plan: UpdateReview; installation_allowed: boolean; execution_available: boolean; }
export type UpdateJobPhase = "preparation_requested" | "preparing" | "preparation_failed" | "ready"
  | "checking" | "stopping" | "handoff_failed" | "backing_up" | "installing" | "verifying"
  | "installed" | "restarting" | "activating" | "finalizing" | "restart_failed" | "succeeded" | "failed" | "cancelled";
export interface UpdateJob extends UpdateTarget {
  recorded_phase: UpdateJobPhase; recovery_active?: boolean; service_restored?: boolean; previous_version?: string;
  mutation_started: boolean; execution_confirmation_id: string | null; recovery_command?: string;
}
export const checkVersion = (token: string, base: string = "", channelStatus = false): Promise<VersionCheckResult> =>
  request(`${base}/api/settings/version-check${channelStatus ? "?channel_status=1" : ""}`, token, undefined, 90_000);
export const changeUpdateChannel = /*#__PURE__*/ mut<ChannelRevision, [channel: UpdateChannel, revision: number]>(
  "settings.nanobot.update.channel", (channel, revision) => ({ channel, revision }),
);
export const createUpdateReview = /*#__PURE__*/ mut<UpdateReviewResponse>(
  "settings.nanobot.update.plan", () => ({ restart_running: true }), 60_000,
);
export const readUpdateReview = /*#__PURE__*/ idGet<UpdateReviewResponse>("/api/settings/nanobot-update/plan");
export const readUpdateJob = /*#__PURE__*/ idGet<{ job: UpdateJob }>("/api/settings/nanobot-update/job");
export const prepareUpdate = /*#__PURE__*/ keyMut<{ job: UpdateJob }>("settings.nanobot.update.prepare", "id");
export const settleUpdate = /*#__PURE__*/ keyMut<{ job: UpdateJob }>("settings.nanobot.update.settle", "id");
export const executeUpdate = /*#__PURE__*/ keyMut<{ job: UpdateJob }>(
  "settings.nanobot.update.execute", "id", { confirm_restart: true },
);
export const fetchCliApps = /*#__PURE__*/ get<T.CliAppsPayload>("/api/settings/cli-apps");
export const fetchInstalledCliApps = /*#__PURE__*/ get<T.CliAppsPayload>("/api/settings/cli-apps?installed_only=1");
export const runCliAppAction = (tx: Tx, action: "install" | "update" | "uninstall" | "test", name: string): Promise<T.CliAppsPayload> => mutation(
  tx, `settings.cli_app.${action}`, { name },
  action === "install" || action === "update" ? PACKAGE_MUTATION_TIMEOUT_MS : undefined,
);
export const fetchNanobotFeatures = /*#__PURE__*/ get<T.NanobotFeaturesPayload>("/api/settings/nanobot-features");
export const enableNanobotFeature = /*#__PURE__*/ mut<T.NanobotFeaturesPayload, [
  name: string, options?: Instance & { installOnly?: boolean },
]>(
  "settings.feature.enable",
  (name, options) => ({ name, ...instance(options), ...(options?.installOnly ? { install_only: true } : {}) }),
  PACKAGE_MUTATION_TIMEOUT_MS,
);
export const disableNanobotFeature = /*#__PURE__*/ mut<T.NanobotFeaturesPayload, [name: string, options?: Instance]>(
  "settings.feature.disable", (name, options) => ({ name, ...instance(options) }),
);
export const fetchPairingRequests = /*#__PURE__*/ get<T.PairingPayload>("/api/settings/pairing");
export const runPairingAction = (tx: Tx, action: "approve" | "deny", code: string): Promise<T.PairingPayload> =>
  mutation(tx, `settings.pairing.${action}`, { code });
export const startChannelConnect = <R = T.ChannelConnectPayload>(
  tx: Tx, channel: string, params: Readonly<Record<string, string | boolean>> = {},
): Promise<R> => mutation(tx, "settings.channel.connect.start", { ...params, channel }, PACKAGE_MUTATION_TIMEOUT_MS);
export const pollChannelConnect = /*#__PURE__*/ mut<T.ChannelConnectPayload, [
  channel: string, sessionId: string, params?: Readonly<Record<string, string>>,
]>(
  "settings.channel.connect.poll",
  (channel, sessionId, params = {}) => {
    const values = { ...params };
    delete values.session_id;
    return { channel, session_id: sessionId, ...values };
  },
  PACKAGE_MUTATION_TIMEOUT_MS,
);
export const cancelChannelConnect = /*#__PURE__*/ mut<T.ChannelConnectPayload, [channel: string, sessionId: string]>(
  "settings.channel.connect.cancel", (channel, sessionId) => ({ channel, session_id: sessionId }),
);
export const configureChannel = /*#__PURE__*/ mut<T.ChannelConfigurePayload, [
  name: string, values: ChannelValues, options?: Instance & { enable?: boolean },
]>(
  "settings.channel.configure",
  (name, values, options = {}) => ({
    name, values, ...(options.enable !== undefined ? { enable: options.enable } : {}), ...instance(options),
  }),
  PACKAGE_MUTATION_TIMEOUT_MS,
);
export const validateChannel = /*#__PURE__*/ mut<T.ChannelValidationPayload, [
  name: string, values?: ChannelValues, options?: Instance,
]>("settings.channel.validate", (name, values = {}, options) => ({ name, values, ...instance(options) }));
const AUTOMATIC_APIS = ["chat_completions", "responses", "anthropic_messages", "bedrock_converse", "transcription"] as const;
export async function fetchAutomaticModelAPI(
  token: string, provider: string, model: string, reasoningEffort: string,
): Promise<T.AutomaticModelAPIPayload> {
  const query = new URLSearchParams({ provider, model, reasoning_effort: reasoningEffort });
  const payload = await request<unknown>(`/api/settings/model-api?${query}`, token);
  if (!isRecord(payload) || !isStr(payload.provider) || !isStr(payload.api)
    || !(AUTOMATIC_APIS as readonly string[]).includes(payload.api)) {
    throw new Error("Invalid model API resolution");
  }
  return { provider: payload.provider, api: payload.api as T.AutomaticModelAPIPayload["api"] };
}
export const fetchProviderModels = /*#__PURE__*/ resGet<T.ProviderModelsPayload, [
  provider: string, base?: string, options?: { refresh?: boolean },
]>((provider, base = "", options) => `${base}/api/settings/provider-models?${new URLSearchParams({
  provider, ...(options?.refresh ? { refresh: "1" } : {}),
})}`);
function generationSettings(config: T.ModelGenerationSettings) {
  const payload = optionalFields(config, "maxTokens", "contextWindowTokens", "temperature", "supportsImages",
    "api", "extraHeaders", "extraQuery", "extraBody");
  if (config.reasoningEffort !== undefined) payload.reasoning_effort = config.reasoningEffort ?? "";
  if (config.codexFastMode !== undefined) payload.codex_fast_mode = config.codexFastMode ?? "";
  return payload;
}
export const createModelConfiguration = /*#__PURE__*/ mut<T.SettingsPayload, [configuration: T.ModelConfigurationCreate]>(
  "settings.model_configuration.create", config => ({
    name: config.name, provider: config.provider, model: config.model,
    append_to_order: true, include_usage: false, ...generationSettings(config),
  }),
);
export const updateModelConfiguration = /*#__PURE__*/ mut<T.SettingsPayload, [configuration: T.ModelConfigurationUpdate]>(
  "settings.model_configuration.update", config => ({
    name: config.name, include_usage: false,
    ...optionalFields(config, "newName", "provider", "model"), ...generationSettings(config),
  }),
);
export const deleteModelConfiguration = /*#__PURE__*/ keyMut<T.SettingsPayload>("settings.model_configuration.delete", "name");
export const migrateModelConfigurations = /*#__PURE__*/ mut<T.SettingsPayload>("settings.model_configuration.migrate");
export const updateModelCallOrder = /*#__PURE__*/ keyMut<T.SettingsPayload, string[]>("settings.model_call_order.update", "order");
export const updateProviderSettings = /*#__PURE__*/ spreadMut<T.SettingsPayload, T.ProviderSettingsUpdate>("settings.provider.update");
export const deleteProviderSettings = /*#__PURE__*/ keyMut<T.SettingsPayload>("settings.provider.delete", "provider");
export const createProviderSettings = /*#__PURE__*/ spreadMut<T.SettingsPayload, T.ProviderCreationUpdate>("settings.provider.create");
export const testProviderConnection = /*#__PURE__*/ spreadMut<T.ProviderConnectionTestPayload, T.ProviderConnectionTestRequest>(
  "settings.provider.test",
);
export const loginProviderOAuth = /*#__PURE__*/ mut<T.ProviderOAuthLoginResult, [
  provider: string, remoteBrowserAccess?: boolean,
]>("settings.provider.oauth_login", (provider, remote) => ({ provider, ...(remote ? { remote_browser: true } : {}) }));
export const completeProviderOAuth = /*#__PURE__*/ mut<T.ProviderOAuthCompletionResult, [
  provider: string, flowId: string, authorizationResponse?: string,
]>("settings.provider.oauth_complete", (provider, flowId, response) => ({
  provider, flow_id: flowId, ...(response ? { authorization_response: response } : {}),
}));
export async function cancelProviderOAuth(tx: Tx, provider: string, flowId: string): Promise<void> {
  await mutation(tx, "settings.provider.oauth_complete", { provider, flow_id: flowId, cancel: true });
}
export const logoutProviderOAuth = /*#__PURE__*/ keyMut<T.SettingsPayload>("settings.provider.oauth_logout", "provider");
