import type {
  AgentPluginRuntimeServiceInfo,
  AgentPluginRuntimeServiceStatus,
  McpPresetInfo,
} from "@/lib/types";

export function getAgentPluginPackageName(preset: Pick<McpPresetInfo, "name">): string {
  return preset.name.startsWith("plugin-") ? preset.name.slice("plugin-".length) : preset.name;
}

/**
 * True only when the plugin actually ships Skills or MCP servers.
 * Never infer Skills/MCP presence from the legacy `enabled` marker.
 */
export function hasLegacySkillsOrMcp(
  preset: Pick<McpPresetInfo, "plugin_skills" | "plugin_servers">,
): boolean {
  return Boolean(
    (preset.plugin_skills?.length ?? 0) > 0
    || (preset.plugin_servers?.length ?? 0) > 0,
  );
}

export function hasPluginWebuiViews(preset: Pick<McpPresetInfo, "webui_views">): boolean {
  return (preset.webui_views?.length ?? 0) > 0;
}

export function hasPluginRuntimeService(preset: Pick<McpPresetInfo, "runtime_service">): boolean {
  return Boolean(preset.runtime_service?.declared);
}

/**
 * Legacy Skills/MCP toggle applies to plugins that ship Skills or MCP servers,
 * or declare neither Pages nor Runtime services (preserving backwards-compatible
 * minimal fixtures). Pure runtime or page-only plugins never resurrect the legacy toggle.
 */
export function hasLegacyEnableControl(
  preset: Pick<McpPresetInfo, "plugin_skills" | "plugin_servers" | "webui_views" | "runtime_service">,
): boolean {
  return hasLegacySkillsOrMcp(preset) || (!hasPluginWebuiViews(preset) && !hasPluginRuntimeService(preset));
}

export function isRuntimeServiceActive(
  service: Pick<AgentPluginRuntimeServiceInfo, "status"> | undefined,
): boolean {
  return service?.status === "running";
}

export function isRuntimeOnlyPlugin(
  preset: Pick<McpPresetInfo, "source" | "plugin_skills" | "plugin_servers" | "webui_views" | "runtime_service">,
): boolean {
  return (
    preset.source === "agent-plugin"
    && hasPluginRuntimeService(preset)
    && !hasPluginWebuiViews(preset)
    && !hasLegacySkillsOrMcp(preset)
  );
}

export function isAgentPluginReady(
  preset: Pick<McpPresetInfo, "plugin_skills" | "plugin_servers" | "enabled" | "webui_views" | "webui_authorized" | "runtime_service">,
): boolean {
  const legacyReady = hasLegacyEnableControl(preset) && Boolean(preset.enabled);
  const pagesReady = Boolean(preset.webui_authorized);
  const runtimeReady = isRuntimeServiceActive(preset.runtime_service);
  return legacyReady || pagesReady || runtimeReady;
}

export function runtimeServiceStatusMeta(
  service: Pick<AgentPluginRuntimeServiceInfo, "status"> | undefined,
): {
  status: AgentPluginRuntimeServiceStatus;
  labelKey: string;
  fallback: string;
  tone: "success" | "warning" | "neutral";
} {
  const status: AgentPluginRuntimeServiceStatus = service?.status ?? "disabled";
  switch (status) {
    case "running":
      return {
        status,
        labelKey: "settings.apps.runtimeStatusRunning",
        fallback: "Running",
        tone: "success",
      };
    case "authorized":
      return {
        status,
        labelKey: "settings.apps.runtimeStatusAuthorized",
        fallback: "Authorized, not running",
        tone: "neutral",
      };
    case "fingerprint_changed":
      return {
        status,
        labelKey: "settings.apps.runtimeStatusChanged",
        fallback: "Files changed",
        tone: "warning",
      };
    default:
      return {
        status: "disabled",
        labelKey: "settings.apps.runtimeStatusDisabled",
        fallback: "Not enabled",
        tone: "neutral",
      };
  }
}
