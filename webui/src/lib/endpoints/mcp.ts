import type { McpPresetAction, McpPresetsPayload, McpOAuthFlowPayload } from "../types";
import { readEndpoint, type WebUIMutationTransport, mutation, mutationEndpoint, resourceEndpoint } from "./transport";

type McpValues = Record<string, string>;

function compactMcpValues(values: Record<string, unknown>) {
  const payload: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(values)) {
    const value = typeof raw === "string" ? raw.trim() : raw;
    if (value != null && value !== "") payload[key] = value;
  }
  return payload;
}

export const fetchMcpPresets = /*#__PURE__*/ readEndpoint<McpPresetsPayload>("/api/settings/mcp-presets");

export const startMcpOAuth = /*#__PURE__*/ mutationEndpoint<McpOAuthFlowPayload, [
  name: string, reset?: boolean, values?: McpValues,
]>(
  "settings.mcp.oauth_start",
  (name, reset, values) => ({ ...values, name, ...(reset ? { reset: true } : {}) }),
  30_000,
);

export const fetchMcpOAuthStatus = /*#__PURE__*/ resourceEndpoint<McpOAuthFlowPayload, [flowId: string, base?: string]>(
  (flowId, base = "") => `${base}/api/settings/mcp-oauth/status?${new URLSearchParams({ flow_id: flowId })}`,
);

export const completeMcpOAuth = /*#__PURE__*/ mutationEndpoint<McpOAuthFlowPayload, [flowId: string, callbackUrl: string]>(
  "settings.mcp.oauth_complete", (flowId, callbackUrl) => ({ flow_id: flowId, callback_url: callbackUrl }),
);

export const cancelMcpOAuth = /*#__PURE__*/ mutationEndpoint<McpOAuthFlowPayload, [flowId: string]>(
  "settings.mcp.oauth_cancel", flowId => ({ flow_id: flowId }),
);

export async function runMcpPresetAction(
  transport: WebUIMutationTransport,
  action: McpPresetAction,
  name: string,
  values: McpValues = {},
): Promise<McpPresetsPayload> {
  return mutation(transport, `settings.mcp.${action}`, { name, ...compactMcpValues(values) });
}

export const saveCustomMcpServer = /*#__PURE__*/ mutationEndpoint<McpPresetsPayload, [values: McpValues]>(
  "settings.mcp.custom", compactMcpValues,
);

export const importMcpConfig = /*#__PURE__*/ mutationEndpoint<McpPresetsPayload, [config: string]>(
  "settings.mcp.import", config => ({ config }),
);

export const updateMcpServerTools = /*#__PURE__*/ mutationEndpoint<McpPresetsPayload, [name: string, enabledTools: string[]]>(
  "settings.mcp.tools", (name, enabledTools) => ({ name, enabled_tools: enabledTools }),
);
