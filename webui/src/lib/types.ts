import type { CodexFastMode, SessionHandle, SessionModelOptions, WorkspaceScopePayload } from "../../../packages/client-core/sessions";
import type { SubagentTaskSnapshot } from "../../../packages/client-core/subagent-tasks";
import type { ContextCompaction, RetryStatus as WireRetryStatus } from "../../../packages/client-events/notifications";
import type { ThreadProjectionEvent } from "./types/events";
export type { RecoveryState } from "../../../packages/client-events/notifications";
export type { ChatSummary, CodexFastMode, SessionHandle, SessionModelOptions, WorkspaceAccessMode, WorkspaceScopePayload } from "../../../packages/client-core/sessions";
export type { SubagentTaskSnapshot } from "../../../packages/client-core/subagent-tasks";
export type { ConnectionStatus } from "../../../packages/client-core/gateway-connection";
export type * from "./types/events";
type WireKey<K extends string> = K extends `${infer Head}${infer Tail}`
  ? `${Head extends Lowercase<Head> ? Head : `_${Lowercase<Head>}`}${WireKey<Tail>}` : K;
// Only the field names change on the wire. Nested values retain their own contracts.
export type WireFields<T> = { [K in keyof T as WireKey<K & string>]: T[K] };
type AuthType = "api_key" | "oauth";
type RunStatus = "ok" | "error" | "skipped" | string;
type ActionOk = { ok: boolean; message: string };
type Named = { name: string; label: string };
type StrMap = Record<string, string>;
export interface FileReferenceMetadata { path: string; relative_path: string | null; }
export type FilePreviewPayload = { path: string; display_path: string; project_path: string; size: number } & (
  | { kind?: "text"; language: string; content: string; truncated: boolean }
  | { kind: "image"; mime_type: string; data_url: string }
);
export type RuntimeSurface = "browser" | "native";
export interface RuntimeCapabilities {
  can_restart_engine: boolean; can_open_logs: boolean; can_export_diagnostics: boolean;
}
export interface WebUIIngressLimits {
  transport: { max_frame_bytes: number; envelope_reserve_bytes: number }; message: { max_text_bytes: number };
  attachments: { max_count: number; max_file_bytes: number; max_total_bytes: number };
}
export interface BootstrapResponse {
  terminal?: { gatewayId?: string; webui?: { capabilities?: string[] } }; token?: string; api_token?: string;
  ws_path: string; ws_url?: string | null; expires_in?: number; limits?: WebUIIngressLimits;
  model_name?: string | null; runtime_surface?: RuntimeSurface; runtime_capabilities?: RuntimeCapabilities;
}
export type WebuiDefaultAccessMode = "default" | "full";
export interface ProjectDirectory { name: string; path: string; }
export interface WorkspaceDirectoriesPayload {
  partial?: boolean; path: string; parent: string | null; entries: ProjectDirectory[];
  truncated: boolean; host: string; platform: string;
}
export interface WorkspacesPayload {
  schema_version: number; default_access_mode: WebuiDefaultAccessMode; default_scope: WorkspaceScopePayload;
  recent_projects?: ProjectDirectory[]; favorite_projects?: ProjectDirectory[];
  host?: { name: string; platform: string };
  locations?: { home: string; desktop: string | null; drives: (ProjectDirectory & { fixed: boolean })[] };
  controls: { can_change_project: boolean; can_browse_directories?: boolean; can_resolve_project?: boolean; can_manage_favorites?: boolean };
}
export type WorkbenchLayout = "columns" | "rows" | "grid" | "bsp" | "main-stack";
export interface WorkbenchTabState {
  explicit: boolean; title: string | null; paneKeys: string[]; layoutPaneKeys: string[];
  layout: WorkbenchLayout; splitRatios: number[];
}
export interface WorkbenchState { version: 1; tabs: Record<string, WorkbenchTabState>; }
export interface SidebarStatePayload {
  schema_version: number; pinned_keys: string[]; session_order: string[]; title_overrides: StrMap;
  project_name_overrides: StrMap; tags_by_key: Record<string, string[]>; collapsed_groups: Record<string, boolean>;
  workbench: WorkbenchState; updated_at?: string | null;
  view: { density: "comfortable" | "compact"; show_archived: boolean; sort: "updated_desc" | "created_desc" | "title_asc" | "manual" };
}
export interface SessionDeleteItem { key: string; label: string; }
export interface SessionDeleteResult {
  deleted: boolean; blocked_by_automations?: boolean; automations?: SessionAutomationJob[];
}
export interface ActiveDialogueRow {
  key: string; sequence: number; viewed_until_ms: number; active_until_ms: number;
  queued: boolean; unread: boolean; running: boolean; recovery: boolean; pinned: boolean;
}
export interface ActiveDialogueIntent extends Partial<Pick<ActiveDialogueRow, "queued" | "unread" | "pinned">> {
  viewed?: true;
}
export interface SubagentTasksPayload { tasks: SubagentTaskSnapshot[]; }
export interface PromotedSubagentChat extends Pick<SubagentTaskSnapshot, "session_key" | "parent_session_key"> {
  chat_id: string; task: SubagentTaskSnapshot;
}
export interface UIContextCompaction extends ContextCompaction {
  contextSnapshot?: ContextSnapshot; turnSeq?: number; announce?: boolean;
}
export type UITurnPhase = "user" | "reasoning" | "activity" | "answer" | "complete";
export type MessageDeliveryStatus = "sending" | "accepted" | "failed";
export type InputProcessingStatus = "pending" | "consumed";
export type MessageDeliveryErrorKind = "message_too_big" | "workspace_scope_rejected" | "turn_rejected";
export interface UIImage { url?: string; name?: string; }
export type UIMediaKind = import("../../../packages/client-events/attachments").LocalAttachment["kind"];
export interface UIMediaAttachment extends UIImage { kind: UIMediaKind; document?: string; }
export interface TurnUsage {
  prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cached_tokens?: number;
  cache_write_tokens?: number; context_tokens?: number; request_count?: number; estimated_tokens?: number;
  generation_ms?: number; measured_completion_tokens?: number; ttft_ms?: number; timed_requests?: number;
}
export interface ResponseSource { provider: string; model: string; preset: string; fallback?: boolean; }
export interface RetryStatus extends WireRetryStatus { next_retry_at?: number; turn_id?: string; }
export interface TriggerCommandResultInfo { id: string; name: string; command: string; }
export interface UIMessage {
  id: string; role: "user" | "assistant" | "tool" | "system"; content: string; renderAs?: "text";
  sideChannel?: true; responseSources?: ResponseSource[]; inputId?: string; responseInputIds?: string[];
  kind?: "message" | "trace" | "compaction" | "turn_stopped"; isStreaming?: boolean; answerClosed?: boolean;
  createdAt: number; traces?: string[]; toolEvents?: ToolProgressEvent[];
  traceDetail?: { ref: string; bytes: number; traceCount: number }; fileEdits?: UIFileEdit[];
  activitySegmentId?: string; activityKind?: "model"; compaction?: UIContextCompaction; announceStop?: true;
  images?: UIImage[]; media?: UIMediaAttachment[]; cliApps?: UICliAppAttachment[];
  mcpPresets?: UIMcpPresetAttachment[]; sessionMentions?: SessionMention[]; reasoning?: string;
  reasoningStreaming?: boolean; latencyMs?: number; completedAt?: number; usage?: TurnUsage;
  roundUsages?: TurnUsage[]; contextWindowTokens?: number;
  source?: { kind: "cron" | "local_trigger" | "trigger" | string; label?: string };
  sessionMessage?: UISessionMessage; turnId?: string; turnPhase?: UITurnPhase; turnSeq?: number;
  projectionStartSeq?: number; streamId?: string; reasoningStreamId?: string;
  deliveryStatus?: MessageDeliveryStatus; processingStatus?: InputProcessingStatus;
  deliveryErrorKind?: MessageDeliveryErrorKind; deliveryErrorDetail?: string;
}
export interface ContextGraphNode { path: string; name: string; state: "loaded" | "discovered"; tokens: number; }
export interface ContextGraph { nodes: ContextGraphNode[]; edges: { source: string; target: string }[]; }
export interface ContextInspection { graph: ContextGraph; estimated_tokens: number; context_window_tokens: number; }
type SnapshotUsage = Pick<UIMessage, "turnSeq" | "usage" | "contextWindowTokens">;
export interface ContextSnapshot extends SnapshotUsage { estimatedTokens?: number; id: string; graph: ContextGraph; }
export interface UIModelRequestSnapshot extends SnapshotUsage, Pick<UIMessage, "createdAt" | "completedAt" | "roundUsages"> {
  contextSnapshots?: ContextSnapshot[]; runId: string; sequence: number; retiredRunIds: string[];
  usageTurnSeq?: number; ended?: boolean;
}
interface AppAttachment extends Partial<Pick<AppListing, "display_name" | "category" | "logo_url" | "brand_color">> {
  name: string;
}
export interface UICliAppAttachment extends AppAttachment { entry_point?: string; }
export interface UIMcpPresetAttachment extends AppAttachment { transport?: string; status?: string; configured?: boolean; }
export interface SessionMention { id?: string; name: string; session_key: string; title: string; }
export interface UISessionMessage { message_id: string; session: SessionHandle; }
export type GoalStateWsPayload = import("../../../packages/client-core/client-run-ledger").GoalState;
export interface ToolProgressEvent {
  version?: number; phase?: "start" | "end" | "error" | string; call_id?: string; batch_id?: string;
  name?: string; arguments?: unknown; result?: unknown; error?: unknown; error_code?: string;
  started_at_ms?: number; elapsed_ms?: number; files?: unknown[]; embeds?: unknown[];
}
export interface UIFileDiff { format: "unified" | string; context?: number; truncated?: boolean; text?: string; }
interface FileChange { added: number; deleted: number; diff?: UIFileDiff; }
export interface UIFileEdit extends FileChange, Pick<ToolProgressEvent, "version" | "phase"> {
  call_id: string; tool: string; path: string; absolute_path?: string; approximate?: boolean;
  status: "editing" | "done" | "error"; operation?: "create" | "edit" | "delete" | string; binary?: boolean;
  error?: string; pending?: boolean; turn_diff?: FileChange | null;
}
export type OutboundMedia = import("../../../packages/client-events/attachments").DraftAttachment;
export type OutboundCliAppMention = UICliAppAttachment;
export type OutboundMcpPresetMention = UIMcpPresetAttachment;
export interface ModelOptionsCapability {
  reasoning_effort: { default: string | null; values: string[] };
  codex_fast_mode?: { default: CodexFastMode; ultrafast_supported?: boolean };
}
export type ModelRequestAPI = "chat_completions" | "responses" | "anthropic_messages";
export interface ModelAPIConfig { supported_apis: ModelRequestAPI[]; preferred_api?: ModelRequestAPI | null; }
export type ProviderRequestAPI = ModelRequestAPI | "bedrock_converse" | "transcription";
export interface AutomaticModelAPIPayload { provider: string; api: ProviderRequestAPI; }
interface ProviderModelInfo {
  id: string; label?: string | null; description?: string | null; owned_by?: string | null;
  context_window?: number | null; max_output_tokens?: number; input_modalities?: string[];
  output_modalities?: string[]; reasoning_efforts?: string[]; default_reasoning_effort?: string;
  supports_backend_search?: boolean; supports_ultrafast?: boolean | null; api?: ModelAPIConfig | null;
}
interface ProviderResult<Success extends string> {
  provider: string; model_count: number; message?: string | null;
  status: Success | "unsupported" | "not_configured" | "auth_error" | "missing_api_base" | "error";
}
export interface ProviderModelsPayload extends ProviderResult<"available"> {
  label: string; models: ProviderModelInfo[]; fetched_at?: number;
  catalog_kind: "builtin" | "hybrid" | "official" | "catalog" | "local" | "custom" | "unsupported";
  source?: "remote" | "cache" | "stale" | "fallback"; error_kind?: "auth_required" | "unavailable" | null;
}
interface ProviderConnection {
  api?: ModelAPIConfig | null; extraHeaders?: string; extraQuery?: string; apiKey?: string;
  apiBase?: string; use_proxy?: boolean;
}
interface ProviderConfiguration extends ProviderConnection { extraBody?: string; thinkingStyle?: string; }
export interface ProviderConnectionTestRequest extends ProviderConnection { provider: string; }
export interface ProviderConnectionTestPayload extends ProviderResult<"ok"> {
  verification?: "verified" | "reachable" | "unauthorized" | "forbidden" | "rateLimited" | "unsupported" | "invalid" | "reenter" | "networkError" | "timeout" | "failed" | null;
  ok: boolean;
}
export interface ProviderOAuthAuthorizationRequired {
  status: "authorization_required"; provider: string; flow_id: string; authorization_url: string;
  expires_in: number; completion_input?: "authorization_code" | "callback_url" | "device_code"; user_code?: string;
}
export interface ProviderOAuthPending extends Pick<ProviderOAuthAuthorizationRequired, "provider" | "flow_id"> {
  status: "pending";
}
export interface ModelGenerationSettings extends Pick<ProviderConfiguration, "api" | "extraHeaders" | "extraQuery" | "extraBody"> {
  maxTokens?: number | "auto"; contextWindowTokens?: number; temperature?: number;
  reasoningEffort?: SessionModelOptions["reasoning_effort"];
  codexFastMode?: SessionModelOptions["codex_fast_mode"]; supportsImages?: boolean;
}
export interface ModelConfigurationCreate extends ModelGenerationSettings { name: string; provider: string; model: string; }
export interface ModelConfigurationUpdate extends Partial<ModelConfigurationCreate> { name: string; newName?: string; }
export interface ProviderSettingsUpdate extends ProviderConfiguration {
  provider: string; displayName?: string; region?: string; profile?: string;
}
export interface ProviderCreationUpdate extends ProviderConfiguration { name: string; apiBase: string; }
export interface SkillSummary {
  name: string; description: string; source: "workspace" | "builtin" | string; enabled?: boolean;
  deletable?: boolean; available: boolean; unavailable_reason?: string;
}
export interface SkillDetail extends SkillSummary {
  requirements: { bins: string[]; env: string[]; missing_bins: string[]; missing_env: string[] };
  install_options?: Array<{ id: string; kind: string; label: string; command: string }>; raw_markdown: string;
}
export interface SkillsPayload { skills: SkillSummary[]; }
export interface SkillActionPayload extends SkillsPayload { last_action: { name: string; enabled: boolean; deleted: boolean }; }
export type MarketplaceProvider = "all" | "skills_sh" | "skillhub";
export interface MarketplaceSkillSummary {
  id: string; skill_id: string; name: string; source: string; provider: Exclude<MarketplaceProvider, "all">;
  installs: number; downloads?: number; url: string; installed: boolean; install_supported: boolean;
  installation_status?: "available" | "installed" | "conflict" | "unknown";
  metric: "installs_24h" | "installs_total"; version?: string; verified?: boolean; requires_api_key?: boolean; rank?: number;
}
interface MarketplaceResults { skills: MarketplaceSkillSummary[]; provider: MarketplaceProvider; install_supported: boolean; }
export interface SkillsSearchPayload extends MarketplaceResults { query: string; }
export interface SkillsTrendingPayload extends MarketplaceResults { period: "24h" | "trending" | "mixed"; }
export interface SkillsTrendsPayload { trends: Record<string, number[]>; }
export interface SkillInstallPayload extends SkillsPayload {
  last_action: { installed: boolean; already_installed: boolean; name: string };
}
interface AppPlan { supported: boolean; strategy?: string; managed_paths?: string[]; verification?: string[]; }
interface AppPresentation {
  display_name: string; description: string; category: string; logo_url?: string | null; brand_color?: string | null;
}
interface AppManifest extends AppPresentation {
  schema: "agent-app.v1" | string; id: string; version?: string; source: string; docs_url?: string | null;
  install: AppPlan; remove: AppPlan; trust: { registry: string; level: string; review_status: string };
  capabilities: Array<{ type: "cli" | "mcp" | "skill" | string; entry_point?: string; path?: string; transport?: string; package?: { manager: string; name?: string }; command?: string; args?: string[]; url?: string; fields?: Array<{ name: string; target?: string; required?: boolean; secret?: boolean; env_var?: string | null }>; }>;
}
export interface AppListing extends AppPresentation {
  name: string; requires: string; install_supported: boolean; installed: boolean; available: boolean; manifest?: AppManifest;
}
export interface CliAppInfo extends AppListing {
  source: string; entry_point: string; skill_installed: boolean;
  status: "installed" | "missing" | "available" | "unsupported" | "not_installed" | string;
}
export interface AppInstallResult extends ActionOk {
  installed?: boolean; removed?: boolean; verification?: string[]; verification_failed?: string[];
}
export interface CliAppsPayload {
  apps: CliAppInfo[]; installed_count: number; catalog_updated_at?: string | null; catalog_refresh_pending?: boolean;
  last_action?: AppInstallResult & { output?: string | null; still_available?: boolean };
}
export interface SessionAutomationJob {
  chat_binding_revision?: string; id: string; name: string; enabled: boolean; protected?: boolean;
  delete_after_run?: boolean; created_at_ms?: number | null; updated_at_ms?: number | null;
  kind?: "local_trigger" | "cron" | string;
  schedule: { kind: "at" | "every" | "cron" | "local" | string; at_ms?: number | null; every_ms?: number | null; expr?: string | null; tz?: string | null };
  payload: { message: string; kind?: "agent_turn" | "system_event" | "local_trigger" | string; command?: string };
  state: { next_run_at_ms?: number | null; last_run_at_ms?: number | null; last_status?: RunStatus | null; last_error?: string | null; pending?: boolean; run_history?: Array<{ run_at_ms: number; status: RunStatus; duration_ms?: number; error?: string | null; webui_session_key?: string | null }>; };
  origin?: { session_key?: string; channel: string; chat_id?: string; title?: string; preview?: string } | null;
  trigger?: { id: string; command: string };
}
export interface AutomationsPayload { jobs: SessionAutomationJob[]; }
export type SessionAutomationsPayload = AutomationsPayload;
export interface AutomationChat { id: string; title: string; channel: string; unavailable?: boolean; }
export interface AutomationChatsPayload { revision: string; current: AutomationChat | null; chats: AutomationChat[]; }
export interface AutomationChatUpdate { target_id: string; revision: string; message: string; }
export interface AutomationUpdatePayload {
  name?: string; message?: string;
  schedule?: { kind: "at" | "every" | "cron"; at_ms?: number; every_ms?: number; expr?: string; tz?: string };
}
export type ChannelRuntimeStatus = "running" | "starting" | "failed" | "stopped" | string;
interface ChannelRuntime {
  name: string; enabled: boolean; running?: boolean; runtime_status?: ChannelRuntimeStatus; runtime_error?: string;
}
interface ChannelConfiguration { configured: boolean; config_values: StrMap; configured_fields: string[]; }
export interface ChannelSetupContractField {
  key: string; field: string; kind: "string" | "secret" | "int" | "bool" | "list" | "enum" | string;
  choices: string[]; required: boolean; default_value?: string; inheritable?: boolean;
}
export interface ChannelSetupContract {
  fields: ChannelSetupContractField[]; requirements?: Array<{ alternatives: string[][] }>;
  official_url?: string; verifies_connection?: boolean;
}
export interface NanobotChannelInstanceInfo extends ChannelRuntime, ChannelConfiguration {
  id: string; display_name?: string; avatar_url?: string;
}
export interface NanobotFeatureInfo extends ChannelRuntime, Partial<ChannelConfiguration> {
  display_name: string; capabilities?: string[]; settings_visible?: boolean; webui?: string;
  type: "channel" | "feature" | string; setup?: ChannelSetupContract; instances?: NanobotChannelInstanceInfo[];
  installed: boolean; requires_dependencies?: boolean; dependencies?: string[]; ready: boolean;
  status: "enabled" | "missing_dependency" | "not_enabled" | string;
  install_supported: boolean; requires_restart: boolean; restart_pending?: boolean;
}
export interface NanobotFeaturesPayload extends Partial<RestartState> {
  features: NanobotFeatureInfo[]; enabled_count: number;
  last_action?: ActionOk & { enabled?: boolean; hot_reload?: boolean };
}
export interface ChannelValidationPayload {
  name: string; status: "connected" | "configured" | "needs_setup" | "invalid" | "unsupported" | string;
  checks: Array<{ id: string; label: string; status: "pass" | "warn" | "fail" | "skipped" | string; message?: string; action_url?: string }>;
  identity?: { name?: string; workspace?: string; account?: string; avatar_url?: string };
  missing_fields: string[]; can_enable: boolean; requires_restart: boolean; checked_at?: string; message?: string;
}
export interface PairingRequestInfo {
  code: string; channel: string; sender_id: string; created_at_ms?: number | null;
  expires_at_ms?: number | null; expires_in_seconds?: number | null; delivery_status?: "sending" | "sent" | "failed";
}
export interface PairingPayload {
  requests: PairingRequestInfo[];
  last_action?: Partial<Pick<PairingRequestInfo, "code" | "channel" | "sender_id">> & ActionOk & { action: "approve" | "deny" | string };
}
export interface ChannelConnectPayload {
  session_id: string; instance_id?: string; status: "pending" | "succeeded" | "expired" | "cancelled" | "failed";
  message?: string; qr_url?: string; interval_ms?: number; expires_at_ms?: number; retrying?: boolean;
  nanobot_features?: NanobotFeaturesPayload;
}
export interface ChannelConfigurePayload {
  name: string; saved: boolean; saved_keys?: string[]; nanobot_features?: NanobotFeaturesPayload;
}
export interface McpServerIcon { src: string; mimeType?: string; sizes?: string[]; theme?: "light" | "dark"; }
export interface AgentPluginSkillInfo { name: string; description: string; }
export type McpPresetAction = "enable" | "disable" | "remove" | "test" | "reconnect" | "sign_out" | "proxy";
interface ToolDiscovery {
  tool_count?: number; tool_names?: string[]; tool_descriptions?: StrMap; checked_at?: string | null; error?: string | null;
}
export interface McpPresetInfo extends AppListing, ToolDiscovery {
  icons?: McpServerIcon[]; docs_url: string; transport: "stdio" | "streamableHttp" | "sse" | "oauth" | string;
  auth?: "oauth" | null; use_proxy?: boolean; proxy_apply_status?: "applying" | "applied" | "failed";
  permissions?: string[]; plugin_skills?: AgentPluginSkillInfo[]; plugin_servers?: string[]; version?: string;
  note: string; configured: boolean; enabled?: boolean;
  status: "not_installed" | "configured" | "missing_credentials" | "missing_dependency" | "coming_soon" | string;
  runtime_status?: "connecting" | "connected" | "failed" | string;
  required_fields: Array<Named & { secret: boolean; required: boolean; configured: boolean; placeholder?: string; env_var?: string | null }>;
  connection_summary: string; enabled_tools?: string[]; source?: "preset" | "custom" | string; managed_by_cli?: string | null;
}
export interface McpOAuthFlowPayload extends Partial<RestartState> {
  flow_id: string; name: string; expires_in: number; authorization_url?: string; completion_input?: "callback_url";
  status: "starting" | "authorization_required" | "connecting" | "authorized" | "connected" | "failed" | "cancelled";
  error?: string; hot_reload?: { ok: boolean; message?: string; requires_restart?: boolean };
}
export interface McpPresetsPayload extends Partial<RestartState> {
  plugin_server_icons?: Record<string, McpServerIcon[]>;
  tool_icons?: Record<string, Record<string, McpServerIcon[]>>; presets: McpPresetInfo[];
  proxy_configured?: boolean; installed_count: number;
  hot_reload?: ActionOk & { added?: string[]; changed?: string[]; removed?: string[]; retried?: string[]; connected?: string[]; configured?: string[]; failed?: string[]; tools_removed?: number; requires_restart?: boolean; };
  last_action?: AppInstallResult & ToolDiscovery & { managed_paths_removed?: string[] };
}
export interface PromptIndex {
  prompts: Array<{ id: string; inputId?: string; preview: string; answerPreview: string; createdAt: number; cursor: string; turnId: string }>;
  revision?: string;
}
export interface WebuiThreadPersistedPayload {
  schemaVersion: number; sessionKey?: string; revision?: string; events: ThreadProjectionEvent[];
  projection: "events"; fork_boundary_event_index?: number; completed_turn_ids?: string[];
  has_pending_tool_calls?: boolean; active_turn_id?: string | null; workspace_scope?: WorkspaceScopePayload;
  page?: { history_generation?: string | null; record_range?: { turn: number; start: number; end: number }; recovered_answers?: boolean; before_cursor?: string | null; has_more_before?: boolean; after_cursor?: string | null; has_more_after?: boolean; user_message_offset?: number; truncated_oversized_turn?: boolean; };
}
export interface WebuiThreadTraceDetailPayload { message_id: string; events: ThreadProjectionEvent[]; }
export type ProviderOAuthLoginResult = SettingsPayload | ProviderOAuthAuthorizationRequired;
export type ProviderOAuthCompletionResult = SettingsPayload | ProviderOAuthPending;
export type RuntimeConfigValue = string | number | boolean | string[] | null;
export interface SandboxCheck {
  state: "disabled" | "off" | "unsupported" | "unchecked" | "unavailable" | "passed";
  reason: string; launcher: string | null; revision: string; supported_backend: "bwrap" | "seatbelt" | null;
}
export interface RestartState {
  requires_restart: boolean; restart_required_sections: string[]; restart_required_reasons: string[];
}
interface UsageCounters {
  input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number;
  cache_read_observed_input_tokens: number; cache_write_observed_input_tokens: number;
  cache_miss_tokens?: number; cache_unknown_tokens?: number; total_tokens: number; requests: number;
}
interface UsageDetails {
  reported_tokens: number; estimated_tokens: number; reported_requests: number; estimated_requests: number;
  successful_requests: number; failed_requests: number; generation_ms: number; measured_output_tokens: number;
  ttft_ms: number; timed_requests: number; duration_ms: number;
}
type DailyUsage = UsageCounters & Partial<UsageDetails>;
type ModelIdentity = Pick<ModelConfigurationCreate, "provider" | "model">;
type ModelDefaults = Pick<ModelConfigurationCreate, "maxTokens" | "contextWindowTokens" | "temperature" | "reasoningEffort">;
interface ModelSettings extends WireFields<Required<ModelDefaults>>, WireFields<Pick<ModelConfigurationCreate, "model" | "provider" | "supportsImages" | "api">> {
  resolved_provider?: string | null;
}
interface ProviderInfo extends Named {
  configured: boolean; api_key_hint?: string | null; api_base?: string | null; default_api_base?: string | null;
}
interface RequestOverrides { extra_headers?: StrMap | null; extra_body?: Record<string, unknown> | null; }
interface ModelOverrides extends RequestOverrides { extra_query?: StrMap | null; }
type ProviderSettingEntry = ProviderInfo & ModelOverrides & {
  is_custom?: boolean; auth_type?: AuthType; is_inference_platform?: boolean; api_key_required?: boolean;
  endpoint_presets?: { family?: string; protocol?: string; recommended?: boolean; require_selection: boolean; choices: Array<{ region: string; plan: string; api_base: string; aliases: string[] }>; };
  connection_test_supported?: boolean; model_selectable?: boolean;
  model_catalog?: ProviderModelsPayload["catalog_kind"]; request_apis?: ProviderRequestAPI[];
  adapter_request_apis?: ProviderRequestAPI[]; provider_api_configurable?: boolean;
  supports_output_limit?: boolean; codex_fast_mode_supported?: boolean; codex_ultrafast_models?: string[];
  api?: ModelAPIConfig | null; oauth_account?: string | null; oauth_expires_at?: number | null;
  oauth_login_supported?: boolean; use_proxy?: boolean;
  advanced_fields?: Array<keyof ModelOverrides | "use_proxy" | "thinking_style" | "region" | "profile">;
  thinking_style?: string | null; region?: string | null; profile?: string | null;
};
type UsageSummary = {
  days: Array<DailyUsage & { date: string; sources?: Record<string, DailyUsage> }>; revision?: string;
  range_start?: string; range_end?: string; total_tokens?: number; total_tokens_30d?: number;
  total_tokens_365d?: number; peak_day_tokens?: number; current_streak_days?: number; longest_streak_days?: number;
  active_days_30d?: number; requests_30d?: number; failed_requests_30d?: number; reported_tokens_30d?: number;
  estimated_tokens_30d?: number; cache_read_tokens_30d?: number; cache_read_observed_input_tokens_30d?: number;
  cache_read_rate_30d?: number | null; providers_30d?: Array<ModelIdentity & UsageCounters & UsageDetails>;
  model_days_30d?: Array<ModelIdentity & { date: string; total_tokens: number } & Partial<Pick< DailyUsage, "measured_output_tokens" | "generation_ms" | "ttft_ms" | "timed_requests" | "cache_read_tokens" | "cache_read_observed_input_tokens" >>>;
  updated_at?: string | null;
};
export interface SettingsPayload extends RestartState, Pick<BootstrapResponse, "runtime_surface" | "runtime_capabilities"> {
  runtime_config?: Record<string, RuntimeConfigValue>; surface?: RuntimeSurface;
  apply_state?: { status: "idle" | "pending" | "applying" | "restarting_engine" | "requires_app_restart"; sections: string[] };
  agent: ModelSettings & { resolved_provider: string | null; has_api_key: boolean; model_preset: string | null; timezone: string; tool_hint_max_length: number; };
  model_presets: Array<ModelSettings & ModelOverrides & { name: string; active: boolean; is_default: boolean; reasoning_effort_values?: string[]; codex_fast_mode?: SessionModelOptions["codex_fast_mode"]; model_options?: ModelOptionsCapability; }>;
  model_call_order: string[]; model_call_order_editable: boolean; image_fallback_configured?: boolean;
  model_configuration_migratable?: boolean; created_model_preset?: string; created_provider?: string;
  providers: ProviderSettingEntry[];
  web_search: { provider: string; api_key_hint?: string | null; base_url?: string | null; max_results: number; timeout: number; providers: Array<Named & { credential: "none" | "api_key" | "optional_api_key" | "base_url" }>; };
  web: { enable: boolean; use_proxy?: boolean; user_agent?: string | null; search: Pick<SettingsPayload["web_search"], "max_results" | "timeout">; fetch: { use_jina_reader: boolean }; };
  observability?: { provider: "langfuse" | string; configured: boolean; base_url: string };
  image_generation: WireFields<Omit<ImageGenerationSettingsUpdate, "extraHeaders" | "extraBody">> & RequestOverrides & { provider_configured: boolean; save_dir: string; request_overrides_supported?: boolean; providers: Array<ProviderInfo & { auth_type?: AuthType; models?: string[]; default_model?: string | null; uses_images_api?: boolean }>; };
  transcription?: WireFields<Omit<TranscriptionSettingsUpdate, "language">> & { provider_configured: boolean; language: string | null; providers: ProviderInfo[]; };
  runtime: { config_path: string; workspace_path: string; gateway_host: string; gateway_port: number; dream: { schedule: string } };
  usage?: UsageSummary;
  advanced: WireFields<NetworkSafetySettingsUpdate> & { restrict_to_workspace: boolean; workspace_sandbox?: WorkspaceScopePayload["sandbox_status"]; ssrf_whitelist_count: number; allow_local_preview_access?: boolean; private_service_protection_enabled: boolean; mcp_server_count: number; exec_enabled: boolean; exec_max_runtime_limit?: number; exec_sandbox?: string | null; exec_sandbox_status?: SandboxCheck; exec_path_prepend_set: boolean; exec_path_append_set: boolean; };
  version?: { current: string; commit?: string | null };
  environment?: { python_version: string; os: string; os_version: string; architecture: string };
  docs?: { version: string; base_url: string; chat_apps_url: string; latest_url?: string };
}
export interface WebSearchSettingsUpdate {
  provider: string; apiKey?: string; baseUrl?: string; maxResults?: number; timeout?: number; useJinaReader?: boolean;
}
export interface NetworkSafetySettingsUpdate {
  webuiAllowLocalServiceAccess: boolean; webuiDefaultAccessMode: WebuiDefaultAccessMode;
}
export interface ImageGenerationSettingsUpdate extends ModelIdentity, Pick<ModelConfigurationCreate, "extraHeaders" | "extraBody"> {
  enabled: boolean; defaultAspectRatio: string; defaultImageSize: string; maxImagesPerTurn: number;
}
export interface TranscriptionSettingsUpdate extends ModelIdentity {
  enabled: boolean; language: string; maxDurationSec: number; maxUploadMb: number;
}
