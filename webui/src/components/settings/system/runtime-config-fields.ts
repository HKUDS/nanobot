export interface RuntimeConfigField {
  group: string;
  path: string;
  kind: "toggle" | "text" | "nullable" | "number" | "duration" | "boolean" | "select" | "list" | "idle-compaction";
  options?: string[];
  when?: { path: string; value: string | boolean | string[] };
  manual?: boolean;
  requiresRestart?: boolean;
  min?: number;
  max?: number;
}

export type RuntimeConfigPage = "memory" | "runtime" | "advanced" | "browser" | "network" | "image";

export const RUNTIME_CONFIG_GROUPS: { id: string; page: RuntimeConfigPage; enabledBy?: string }[] = [
  { id: "identity", page: "runtime" },
  { id: "memory", page: "memory" },
  { id: "chat", page: "advanced" },
  { id: "execution", page: "advanced" },
  { id: "sessions", page: "runtime" },
  { id: "tools", page: "runtime" },
  { id: "web", page: "browser" },
  { id: "shell", page: "advanced", enabledBy: "tools.exec.enable" },
  { id: "network", page: "network" },
  { id: "proxy", page: "advanced" },
  { id: "safety", page: "advanced" },
  { id: "cli", page: "advanced", enabledBy: "tools.cli_apps.enable" },
  { id: "gateway", page: "advanced" },
  { id: "storage", page: "image" },
];

export const SANDBOX_LAUNCHER_GROUP = "sandbox-launcher";

export const LANGFUSE_TRACING_FIELD: RuntimeConfigField = {
  group: "observability", path: "agents.defaults.langfuse_enabled", kind: "boolean", requiresRestart: true,
};

export const RUNTIME_CONFIG_FIELDS: RuntimeConfigField[] = [
  LANGFUSE_TRACING_FIELD,
  { group: "identity", path: "agents.defaults.timezone_mode", kind: "toggle", options: ["manual", "auto"], requiresRestart: true },
  { group: "identity", path: "agents.defaults.timezone", kind: "text", when: { path: "agents.defaults.timezone_mode", value: "manual" }, requiresRestart: true },
  { group: "memory", path: "agents.defaults.dream.enabled", kind: "boolean", requiresRestart: true },
  { group: "execution", path: "agents.defaults.provider_retry_mode", kind: "toggle", options: ["standard", "persistent"] },
  { group: "execution", path: "agents.defaults.max_tool_iterations", kind: "number", min: 1 },
  { group: "execution", path: "agents.defaults.max_concurrent_subagents", kind: "number", min: 1, requiresRestart: true },
  { group: "execution", path: "agents.defaults.max_tool_result_chars", kind: "number", min: 1 },
  { group: "execution", path: "agents.defaults.tool_hint_max_length", kind: "number", min: 20, max: 500 },
  { group: "execution", path: "tools.max_session_messages_per_minute", kind: "number", min: 1, requiresRestart: true },
  { group: "sessions", path: "agents.defaults.session_ttl_minutes", kind: "idle-compaction", manual: true },
  { group: "tools", path: "tools.exec.enable", kind: "boolean", requiresRestart: true },
  { group: "tools", path: "tools.file.enable", kind: "boolean", requiresRestart: true },
  { group: "web", path: "tools.web.enable", kind: "boolean" },
  { group: "shell", path: "tools.exec.timeout", kind: "duration", min: 0, requiresRestart: true },
  { group: "shell", path: "tools.exec.path_prepend", kind: "text", requiresRestart: true },
  { group: "shell", path: "tools.exec.path_append", kind: "text", requiresRestart: true },
  { group: "shell", path: "tools.exec.sandbox", kind: "select", options: ["", "bwrap", "seatbelt"], requiresRestart: true },
  { group: SANDBOX_LAUNCHER_GROUP, path: "tools.exec.sandbox_launcher", kind: "text", manual: true, requiresRestart: true },
  { group: "shell", path: "tools.exec.sandbox_ro_binds", kind: "list", when: { path: "tools.exec.sandbox", value: ["bwrap", "seatbelt"] }, requiresRestart: true },
  { group: "shell", path: "tools.exec.sandbox_rw_binds", kind: "list", when: { path: "tools.exec.sandbox", value: ["bwrap", "seatbelt"] }, requiresRestart: true },
  { group: "shell", path: "tools.exec.allowed_env_keys", kind: "list", requiresRestart: true },
  { group: "shell", path: "tools.exec.allow_patterns", kind: "list", requiresRestart: true },
  { group: "shell", path: "tools.exec.deny_patterns", kind: "list", requiresRestart: true },
  { group: "proxy", path: "network.proxy", kind: "nullable", manual: true, requiresRestart: true },
  { group: "network", path: "tools.web.use_proxy", kind: "boolean" },
  { group: "network", path: "tools.web.user_agent", kind: "nullable" },
  { group: "safety", path: "tools.restrict_to_workspace", kind: "boolean", requiresRestart: true },
  { group: "safety", path: "tools.webui_allow_remote_package_install", kind: "boolean" },
  { group: "safety", path: "tools.ssrf_whitelist", kind: "list" },
  { group: "cli", path: "tools.cli_apps.install_timeout", kind: "number", min: 1, max: 3600, requiresRestart: true },
  { group: "cli", path: "tools.cli_apps.run_timeout", kind: "number", min: 1, max: 600, requiresRestart: true },
  { group: "cli", path: "tools.cli_apps.catalog_ttl_seconds", kind: "number", min: 60, max: 86400, requiresRestart: true },
  { group: "gateway", path: "gateway.host", kind: "text", manual: true, requiresRestart: true },
  { group: "gateway", path: "gateway.port", kind: "number", min: 1, max: 65535, manual: true, requiresRestart: true },
  { group: "gateway", path: "gateway.restart_mode", kind: "select", options: ["auto", "exec", "spawn", "exit"] },
  { group: "storage", path: "tools.image_generation.save_dir", kind: "text" },
];
