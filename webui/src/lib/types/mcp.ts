import type { AppManifest } from "./apps";
import type { RestartState } from "./settings";

interface McpPresetField {
  name: string;
  label: string;
  secret: boolean;
  required: boolean;
  configured: boolean;
  placeholder?: string;
  env_var?: string | null;
}

export interface McpServerIcon {
  src: string;
  mimeType?: string;
  sizes?: string[];
  theme?: "light" | "dark";
}

export interface AgentPluginSkillInfo {
  name: string;
  description: string;
}

export interface AgentPluginWebUIViewInfo {
  id: string;
  title: string;
  authorized: boolean;
  runtime_declared: boolean;
  runtime_ready?: boolean;
}

export interface PluginWebUICatalogEntry {
  plugin: string;
  display_name: string;
  description: string;
  version: string;
  logo_url?: string | null;
  brand_color?: string | null;
  fingerprint: string;
  authorized: boolean;
  fingerprint_changed: boolean;
  runtime_ready: boolean;
  views: AgentPluginWebUIViewInfo[];
}

export interface PluginWebUICatalogPayload {
  plugins: PluginWebUICatalogEntry[];
}

export interface PluginWebUIDocumentPayload {
  plugin: string;
  display_name: string;
  view: {
    id: string;
    title: string;
  };
  fingerprint: string;
  authorization_epoch: string;
  html: string;
  runtime_declared: boolean;
  runtime_ready: boolean;
}

export interface PluginWebUIAuthorizeResult {
  plugin: string;
  enabled: boolean;
  fingerprint: string;
  views: AgentPluginWebUIViewInfo[];
  authorized: boolean;
  fingerprint_changed: boolean;
}

export type PluginJobStatus =
  | "pending_approval"
  | "denied"
  | "expired"
  | "revoked"
  | "scheduled"
  | "dispatching"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface PluginJobSessionOption {
  key: string;
  title: string;
  workspace_label?: string;
}

export interface PluginJobRecord {
  job_id: string;
  plugin: string;
  display_name: string;
  package_fingerprint: string;
  title: string;
  instructions: string;
  status: PluginJobStatus;
  delay_seconds: number;
  share_result: boolean;
  approved_share_result: boolean | null;
  requires_session: boolean;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  run_at: number | null;
  completed_at: number | null;
  workspace_label: string;
  effective_workspace_label?: string;
  allowed_tools?: string[];
  capability_mode?: "workspace_readonly" | "reasoning_only";
  destination_label: string;
  target_session_key: string | null;
  target_session_title: string | null;
  result: string | null;
  error_code: string | null;
  error: string | null;
  policy_valid: boolean;
  policy_reason: string | null;
}

export interface PluginJobsPayload {
  jobs: PluginJobRecord[];
  sessions: PluginJobSessionOption[];
}

export interface PluginJobActionResult {
  job: PluginJobRecord;
}

export type McpPresetAction = "enable" | "disable" | "remove" | "test" | "reconnect" | "sign_out" | "proxy";

export interface McpPresetInfo {
  icons?: McpServerIcon[];
  name: string;
  display_name: string;
  category: string;
  description: string;
  docs_url: string;
  transport: "stdio" | "streamableHttp" | "sse" | "oauth" | string;
  auth?: "oauth" | null;
  use_proxy?: boolean;
  proxy_apply_status?: "applying" | "applied" | "failed";
  requires: string;
  permissions?: string[];
  plugin_skills?: AgentPluginSkillInfo[];
  plugin_servers?: string[];
  plugin_fingerprint?: string;
  webui_views?: AgentPluginWebUIViewInfo[];
  webui_authorized?: boolean;
  webui_fingerprint_changed?: boolean;
  version?: string;
  note: string;
  install_supported: boolean;
  installed: boolean;
  configured: boolean;
  enabled?: boolean;
  available: boolean;
  status: "not_installed" | "configured" | "missing_credentials" | "missing_dependency" | "coming_soon" | string;
  runtime_status?: "connecting" | "connected" | "failed" | string;
  logo_url?: string | null;
  brand_color?: string | null;
  required_fields: McpPresetField[];
  connection_summary: string;
  tool_count?: number;
  tool_names?: string[];
  tool_descriptions?: Record<string, string>;
  checked_at?: string | null;
  error?: string | null;
  enabled_tools?: string[];
  source?: "preset" | "custom" | string;
  managed_by_cli?: string | null;
  manifest?: AppManifest;
}

type McpOAuthFlowStatus =
  | "starting"
  | "authorization_required"
  | "connecting"
  | "authorized"
  | "connected"
  | "failed"
  | "cancelled";

export interface McpOAuthFlowPayload extends Partial<RestartState> {
  flow_id: string;
  name: string;
  status: McpOAuthFlowStatus;
  expires_in: number;
  authorization_url?: string;
  completion_input?: "callback_url";
  error?: string;
  hot_reload?: {
    ok: boolean;
    message?: string;
    requires_restart?: boolean;
  };
}

export interface McpPresetsPayload extends Partial<RestartState> {
  plugin_server_icons?: Record<string, McpServerIcon[]>;
  presets: McpPresetInfo[];
  proxy_configured?: boolean;
  installed_count: number;
  hot_reload?: {
    ok: boolean;
    message: string;
    added?: string[];
    changed?: string[];
    removed?: string[];
    retried?: string[];
    connected?: string[];
    configured?: string[];
    failed?: string[];
    tools_removed?: number;
    requires_restart?: boolean;
  };
  last_action?: {
    ok: boolean;
    message: string;
    installed?: boolean;
    removed?: boolean;
    managed_paths_removed?: string[];
    verification?: string[];
    verification_failed?: string[];
    tool_count?: number;
    tool_names?: string[];
    tool_descriptions?: Record<string, string>;
    checked_at?: string | null;
    error?: string | null;
  };
}
