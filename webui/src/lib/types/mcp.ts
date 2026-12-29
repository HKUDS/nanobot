import type { AppListing, AppInstallResult } from "./apps";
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

export type McpPresetAction = "enable" | "disable" | "remove" | "test" | "reconnect" | "sign_out" | "proxy";

interface ToolDiscovery {
  tool_count?: number;
  tool_names?: string[];
  tool_descriptions?: Record<string, string>;
  checked_at?: string | null;
  error?: string | null;
}

export interface McpPresetInfo extends AppListing, ToolDiscovery {
  icons?: McpServerIcon[];
  docs_url: string;
  transport: "stdio" | "streamableHttp" | "sse" | "oauth" | string;
  auth?: "oauth" | null;
  use_proxy?: boolean;
  proxy_apply_status?: "applying" | "applied" | "failed";
  permissions?: string[];
  plugin_skills?: AgentPluginSkillInfo[];
  plugin_servers?: string[];
  version?: string;
  note: string;
  configured: boolean;
  enabled?: boolean;
  status: "not_installed" | "configured" | "missing_credentials" | "missing_dependency" | "coming_soon" | string;
  runtime_status?: "connecting" | "connected" | "failed" | string;
  required_fields: McpPresetField[];
  connection_summary: string;
  enabled_tools?: string[];
  source?: "preset" | "custom" | string;
  managed_by_cli?: string | null;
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
  tool_icons?: Record<string, Record<string, McpServerIcon[]>>;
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
  last_action?: AppInstallResult & ToolDiscovery & { managed_paths_removed?: string[] };
}
