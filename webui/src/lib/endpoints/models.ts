import type {
  AutomaticModelAPIPayload, ModelConfigurationCreate, ModelConfigurationUpdate,
  ModelGenerationSettings, ProviderConnectionTestPayload, ProviderConnectionTestRequest,
  ProviderCreationUpdate, ProviderModelsPayload, ProviderOAuthCompletionResult,
  ProviderOAuthLoginResult, ProviderSettingsUpdate, SettingsPayload,
} from "../types";
import { request, type WebUIMutationTransport, mutation } from "./transport";

export async function fetchAutomaticModelAPI(
  token: string,
  provider: string,
  model: string,
  reasoningEffort: string,
  base: string = "",
): Promise<AutomaticModelAPIPayload> {
  const query = new URLSearchParams({ provider, model, reasoning_effort: reasoningEffort });
  const payload = await request<unknown>(`${base}/api/settings/model-api?${query}`, token);
  if (typeof payload !== "object" || payload === null) throw new Error("Invalid model API resolution");
  const result = payload as Record<string, unknown>;
  const api = result.api;
  if (typeof result.provider !== "string" || (
    api !== "chat_completions" && api !== "responses" && api !== "anthropic_messages"
    && api !== "bedrock_converse" && api !== "transcription"
  )) throw new Error("Invalid model API resolution");
  return { provider: result.provider, api };
}

export async function fetchProviderModels(
  token: string,
  provider: string,
  base: string = "",
  options?: { refresh?: boolean },
): Promise<ProviderModelsPayload> {
  const query = new URLSearchParams();
  query.set("provider", provider);
  if (options?.refresh) query.set("refresh", "1");
  return request(`${base}/api/settings/provider-models?${query}`, token);
}

function modelGenerationSettingsPayload(configuration: ModelGenerationSettings): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const [key, field] of [
    ["maxTokens", "max_tokens"], ["contextWindowTokens", "context_window_tokens"],
    ["temperature", "temperature"], ["supportsImages", "supports_images"], ["api", "api"],
    ["extraHeaders", "extra_headers"], ["extraQuery", "extra_query"], ["extraBody", "extra_body"],
  ] as const) {
    if (configuration[key] !== undefined) payload[field] = configuration[key];
  }
  if (configuration.reasoningEffort !== undefined) payload.reasoning_effort = configuration.reasoningEffort ?? "";
  if (configuration.codexFastMode !== undefined) payload.codex_fast_mode = configuration.codexFastMode ?? "";
  return payload;
}

export async function createModelConfiguration(
  transport: WebUIMutationTransport,
  configuration: ModelConfigurationCreate,
): Promise<Omit<SettingsPayload, "usage"> & Partial<Pick<SettingsPayload, "usage">>> {
  return mutation<Omit<SettingsPayload, "usage">>(
    transport,
    "settings.model_configuration.create",
    {
      name: configuration.name,
      ...(configuration.description !== undefined ? { description: configuration.description } : {}),
      provider: configuration.provider,
      model: configuration.model,
      append_to_order: true,
      include_usage: false,
      ...modelGenerationSettingsPayload(configuration),
    },
  );
}

export async function updateModelConfiguration(
  transport: WebUIMutationTransport,
  configuration: ModelConfigurationUpdate,
): Promise<Omit<SettingsPayload, "usage"> & Partial<Pick<SettingsPayload, "usage">>> {
  return mutation<Omit<SettingsPayload, "usage">>(
    transport,
    "settings.model_configuration.update",
    {
      name: configuration.name,
      include_usage: false,
      ...(configuration.newName !== undefined ? { new_name: configuration.newName } : {}),
      ...(configuration.description !== undefined ? { description: configuration.description } : {}),
      ...(configuration.provider !== undefined ? { provider: configuration.provider } : {}),
      ...(configuration.model !== undefined ? { model: configuration.model } : {}),
      ...modelGenerationSettingsPayload(configuration),
    },
  );
}

export async function deleteModelConfiguration(
  transport: WebUIMutationTransport,
  name: string,
): Promise<SettingsPayload> {
  return mutation<SettingsPayload>(
    transport,
    "settings.model_configuration.delete",
    { name },
  );
}

export async function migrateModelConfigurations(
  transport: WebUIMutationTransport,
): Promise<SettingsPayload> {
  return mutation<SettingsPayload>(transport, "settings.model_configuration.migrate");
}

export async function updateModelCallOrder(
  transport: WebUIMutationTransport,
  order: string[],
): Promise<SettingsPayload> {
  return mutation<SettingsPayload>(transport, "settings.model_call_order.update", { order });
}

export async function updateProviderSettings(
  transport: WebUIMutationTransport,
  update: ProviderSettingsUpdate,
): Promise<SettingsPayload> {
  return mutation<SettingsPayload>(transport, "settings.provider.update", { ...update });
}

export async function createProviderSettings(
  transport: WebUIMutationTransport,
  update: ProviderCreationUpdate,
): Promise<SettingsPayload> {
  return mutation<SettingsPayload>(transport, "settings.provider.create", { ...update });
}

export async function testProviderConnection(
  transport: WebUIMutationTransport,
  update: ProviderConnectionTestRequest,
): Promise<ProviderConnectionTestPayload> {
  return mutation<ProviderConnectionTestPayload>(transport, "settings.provider.test", { ...update });
}

export async function loginProviderOAuth(
  transport: WebUIMutationTransport,
  provider: string,
  remoteBrowserAccess: boolean = false,
): Promise<ProviderOAuthLoginResult> {
  return mutation<ProviderOAuthLoginResult>(
    transport,
    "settings.provider.oauth_login",
    { provider, ...(remoteBrowserAccess ? { remote_browser: true } : {}) },
  );
}

export async function completeProviderOAuth(
  transport: WebUIMutationTransport,
  provider: string,
  flowId: string,
  authorizationResponse?: string,
): Promise<ProviderOAuthCompletionResult> {
  return mutation<ProviderOAuthCompletionResult>(
    transport,
    "settings.provider.oauth_complete",
    {
      provider,
      flow_id: flowId,
      ...(authorizationResponse ? { authorization_response: authorizationResponse } : {}),
    },
  );
}

export async function cancelProviderOAuth(
  transport: WebUIMutationTransport,
  provider: string,
  flowId: string,
): Promise<void> {
  await mutation(transport, "settings.provider.oauth_complete", {
    provider, flow_id: flowId, cancel: true,
  });
}

export async function logoutProviderOAuth(
  transport: WebUIMutationTransport,
  provider: string,
): Promise<SettingsPayload> {
  return mutation<SettingsPayload>(transport, "settings.provider.oauth_logout", { provider });
}
