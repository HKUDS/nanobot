import type { McpPresetInfo } from "@/lib/types";

export function mcpConnectionStatus(preset: McpPresetInfo) {
  if (preset.runtime_status === "authorization_required") return preset.runtime_status;
  if (preset.proxy_apply_status === "applying") return "connecting";
  if (preset.proxy_apply_status === "failed") return "failed";
  return preset.runtime_status;
}
