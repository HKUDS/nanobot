import type {
  AutomaticModelAPIPayload, ModelConfigurationCreate, ModelConfigurationUpdate,
  ModelGenerationSettings, ProviderConnectionTestPayload, ProviderConnectionTestRequest,
  ProviderCreationUpdate, ProviderModelsPayload, ProviderOAuthCompletionResult,
  ProviderOAuthLoginResult, ProviderSettingsUpdate, SettingsPayload,
} from "../types";
import { request, type WebUIMutationTransport, mutation, mutationEndpoint, optionalFields, resourceEndpoint } from "./transport";

export async function fetchAutomaticModelAPI(
  token: string,
  provider: string,
  model: string,
  reasoningEffort: string,
): Promise<AutomaticModelAPIPayload> {
  const query = new URLSearchParams({ provider, model, reasoning_effort: reasoningEffort });
  const payload = await request<unknown>(`/api/settings/model-api?${query}`, token);
  if (typeof payload !== "object" || payload === null) throw new Error("Invalid model API resolution");
  const result = payload as Record<string, unknown>;
  const api = result.api;
  if (typeof result.provider !== "string" || (
    api !== "chat_completions" && api !== "responses" && api !== "anthropic_messages"
    && api !== "bedrock_converse" && api !== "transcription"
  )) throw new Error("Invalid model API resolution");
  return { provider: result.provider, api };
}

export const fetchProviderModels = /*#__PURE__*/ resourceEndpoint<ProviderModelsPayload, [
  provider: string, base?: string, options?: { refresh?: boolean },
]>((provider, base = "", options) => {
  const query = new URLSearchParams({ provider });
  if (options?.refresh) query.set("refresh", "1");
  return `${base}/api/settings/provider-models?${query}`;
});

function generationSettings(config: ModelGenerationSettings) {
  const payload = optionalFields(config, "maxTokens", "contextWindowTokens", "temperature", "supportsImages",
    "api", "extraHeaders", "extraQuery", "extraBody");
  if (config.reasoningEffort !== undefined) payload.reasoning_effort = config.reasoningEffort ?? "";
  if (config.codexFastMode !== undefined) payload.codex_fast_mode = config.codexFastMode ?? "";
  return payload;
}

export const createModelConfiguration = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [configuration: ModelConfigurationCreate]>(
  "settings.model_configuration.create",
  config => ({
    name: config.name,
    provider: config.provider,
    model: config.model,
    append_to_order: true,
    include_usage: false,
    ...generationSettings(config),
  }),
);

export const updateModelConfiguration = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [configuration: ModelConfigurationUpdate]>(
  "settings.model_configuration.update",
  config => ({
    name: config.name,
    include_usage: false,
    ...optionalFields(config, "newName", "provider", "model"),
    ...generationSettings(config),
  }),
);

export const deleteModelConfiguration = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [name: string]>(
  "settings.model_configuration.delete", name => ({ name }),
);

export const migrateModelConfigurations = /*#__PURE__*/ mutationEndpoint<SettingsPayload>("settings.model_configuration.migrate");

export const updateModelCallOrder = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [order: string[]]>(
  "settings.model_call_order.update", order => ({ order }),
);

export const updateProviderSettings = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [update: ProviderSettingsUpdate]>(
  "settings.provider.update", update => ({ ...update }),
);

export const deleteProviderSettings = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [provider: string]>(
  "settings.provider.delete", provider => ({ provider }),
);

export const createProviderSettings = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [update: ProviderCreationUpdate]>(
  "settings.provider.create", update => ({ ...update }),
);

export const testProviderConnection = /*#__PURE__*/ mutationEndpoint<ProviderConnectionTestPayload, [update: ProviderConnectionTestRequest]>(
  "settings.provider.test", update => ({ ...update }),
);

export const loginProviderOAuth = /*#__PURE__*/ mutationEndpoint<ProviderOAuthLoginResult, [provider: string, remoteBrowserAccess?: boolean]>(
  "settings.provider.oauth_login",
  (provider, remoteBrowserAccess) => ({ provider, ...(remoteBrowserAccess ? { remote_browser: true } : {}) }),
);

export const completeProviderOAuth = /*#__PURE__*/ mutationEndpoint<ProviderOAuthCompletionResult, [
  provider: string, flowId: string, authorizationResponse?: string,
]>("settings.provider.oauth_complete", (provider, flowId, response) => ({
  provider,
  flow_id: flowId,
  ...(response ? { authorization_response: response } : {}),
}));

export async function cancelProviderOAuth(
  transport: WebUIMutationTransport,
  provider: string,
  flowId: string,
): Promise<void> {
  await mutation(transport, "settings.provider.oauth_complete", {
    provider, flow_id: flowId, cancel: true,
  });
}

export const logoutProviderOAuth = /*#__PURE__*/ mutationEndpoint<SettingsPayload, [provider: string]>(
  "settings.provider.oauth_logout", provider => ({ provider }),
);
