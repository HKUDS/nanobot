import type { CodexFastMode, SessionModelOptions } from "../../../../packages/client-core/sessions";

export interface ModelOptionsCapability {
  reasoning_effort: { default: string | null; values: string[] };
  codex_fast_mode?: { default: CodexFastMode; ultrafast_supported?: boolean };
}

export type ModelRequestAPI = "chat_completions" | "responses" | "anthropic_messages";

export interface ModelAPIConfig {
  supported_apis: ModelRequestAPI[];
  preferred_api?: ModelRequestAPI | null;
}

export type ProviderRequestAPI = ModelRequestAPI | "bedrock_converse" | "transcription";

export interface AutomaticModelAPIPayload {
  provider: string;
  api: ProviderRequestAPI;
}

interface ProviderModelInfo {
  id: string;
  label?: string | null;
  description?: string | null;
  owned_by?: string | null;
  context_window?: number | null;
  max_output_tokens?: number;
  input_modalities?: string[];
  output_modalities?: string[];
  reasoning_efforts?: string[];
  default_reasoning_effort?: string;
  supports_backend_search?: boolean;
  supports_ultrafast?: boolean | null;
  api?: ModelAPIConfig | null;
}

interface ProviderResult<Success extends string> {
  provider: string;
  status: Success | "unsupported" | "not_configured" | "auth_error" | "missing_api_base" | "error";
  model_count: number;
  message?: string | null;
}

export interface ProviderModelsPayload extends ProviderResult<"available"> {
  label: string;
  catalog_kind:
    | "builtin"
    | "hybrid"
    | "official"
    | "catalog"
    | "local"
    | "custom"
    | "unsupported";
  source?: "remote" | "cache" | "stale" | "fallback";
  error_kind?: "auth_required" | "unavailable" | null;
  models: ProviderModelInfo[];
  fetched_at?: number;
}

interface ProviderConnection {
  api?: ModelAPIConfig | null;
  extraHeaders?: string;
  extraQuery?: string;
  apiKey?: string;
  apiBase?: string;
  use_proxy?: boolean;
}

export interface ProviderConnectionTestRequest extends ProviderConnection {
  provider: string;
}

export interface ProviderConnectionTestPayload extends ProviderResult<"ok"> {
  verification?: "verified" | "reachable" | "unauthorized" | "forbidden" | "rateLimited" | "unsupported"
    | "invalid" | "reenter" | "networkError" | "timeout" | "failed" | null;
  ok: boolean;
}

export interface ProviderOAuthAuthorizationRequired {
  status: "authorization_required";
  provider: string;
  flow_id: string;
  authorization_url: string;
  expires_in: number;
  completion_input?: "authorization_code" | "callback_url" | "device_code";
  user_code?: string;
}

export interface ProviderOAuthPending extends Pick<ProviderOAuthAuthorizationRequired, "provider" | "flow_id"> {
  status: "pending";
}

export interface ModelGenerationSettings extends Pick<ProviderConfiguration, "api" | "extraHeaders" | "extraQuery" | "extraBody"> {
  maxTokens?: number | "auto";
  contextWindowTokens?: number;
  temperature?: number;
  reasoningEffort?: SessionModelOptions["reasoning_effort"];
  codexFastMode?: SessionModelOptions["codex_fast_mode"];
  supportsImages?: boolean;
}

export interface ModelConfigurationCreate extends ModelGenerationSettings {
  name: string;
  provider: string;
  model: string;
}

export interface ModelConfigurationUpdate extends Partial<ModelConfigurationCreate> {
  name: string;
  newName?: string;
}

interface ProviderConfiguration extends ProviderConnection {
  extraBody?: string;
  thinkingStyle?: string;
}

export interface ProviderSettingsUpdate extends ProviderConfiguration {
  provider: string;
  displayName?: string;
  region?: string;
  profile?: string;
}

export interface ProviderCreationUpdate extends ProviderConfiguration {
  name: string;
  apiBase: string;
}
