import type { SessionModelOptions, WorkspaceScopePayload } from "../../../../packages/client-core/sessions";
import type {
  ProviderOAuthAuthorizationRequired, ProviderOAuthPending, ModelAPIConfig, ModelConfigurationCreate,
  ModelOptionsCapability, ProviderModelsPayload, ProviderRequestAPI,
} from "./models";
import type { BootstrapResponse, RuntimeSurface } from "./bootstrap";
import type { WireFields } from "./messages";
import type { WebuiDefaultAccessMode } from "./workspaces";

type SettingsApplyStatus =
  | "idle"
  | "pending"
  | "applying"
  | "restarting_engine"
  | "requires_app_restart";

export type ProviderOAuthLoginResult = SettingsPayload | ProviderOAuthAuthorizationRequired;
export type ProviderOAuthCompletionResult = SettingsPayload | ProviderOAuthPending;

export type RuntimeConfigValue = string | number | boolean | string[] | null;


export interface SandboxCheck {
  state: "disabled" | "off" | "unsupported" | "unchecked" | "unavailable" | "passed";
  reason: string;
  launcher: string | null;
  revision: string;
  supported_backend: "bwrap" | "seatbelt" | null;
}

export interface RestartState {
  requires_restart: boolean;
  restart_required_sections: string[];
  restart_required_reasons: string[];
}

interface UsageCounters {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_read_observed_input_tokens: number;
  cache_write_observed_input_tokens: number;
  cache_miss_tokens?: number;
  cache_unknown_tokens?: number;
  total_tokens: number;
  requests: number;
}

interface UsageDetails {
  reported_tokens: number;
  estimated_tokens: number;
  reported_requests: number;
  estimated_requests: number;
  successful_requests: number;
  failed_requests: number;
  generation_ms: number;
  measured_output_tokens: number;
  ttft_ms: number;
  timed_requests: number;
  duration_ms: number;
}

type DailyUsage = UsageCounters & Partial<UsageDetails>;

type ModelDefaults = Pick<ModelConfigurationCreate, "maxTokens" | "contextWindowTokens" | "temperature" | "reasoningEffort">;

interface ModelSettings extends WireFields<Required<ModelDefaults>>,
  WireFields<Pick<ModelConfigurationCreate, "model" | "provider" | "supportsImages" | "api">> {
  resolved_provider?: string | null;
}

interface ProviderInfo {
  name: string;
  label: string;
  configured: boolean;
  api_key_hint?: string | null;
  api_base?: string | null;
  default_api_base?: string | null;
}

interface RequestOverrides {
  extra_headers?: Record<string, string> | null;
  extra_body?: Record<string, unknown> | null;
}

interface ModelOverrides extends RequestOverrides {
  extra_query?: Record<string, string> | null;
}

export interface SettingsPayload extends RestartState, Pick<BootstrapResponse, "runtime_surface" | "runtime_capabilities"> {
  runtime_config?: Record<string, RuntimeConfigValue>;
  surface?: RuntimeSurface;
  apply_state?: {
    status: SettingsApplyStatus;
    sections: string[];
  };
  agent: ModelSettings & {
    resolved_provider: string | null;
    has_api_key: boolean;
    model_preset: string | null;
    timezone: string;
    tool_hint_max_length: number;
  };
  model_presets: Array<ModelSettings & ModelOverrides & {
    name: string;
    active: boolean;
    is_default: boolean;
    reasoning_effort_values?: string[];
    codex_fast_mode?: SessionModelOptions["codex_fast_mode"];
    model_options?: ModelOptionsCapability;
  }>;
  model_call_order: string[];
  model_call_order_editable: boolean;
  image_fallback_configured?: boolean;
  model_configuration_migratable?: boolean;
  created_model_preset?: string;
  created_provider?: string;
  providers: Array<ProviderInfo & ModelOverrides & {
    is_custom?: boolean;
    auth_type?: "api_key" | "oauth";
    is_inference_platform?: boolean;
    endpoint_presets?: {
      family?: string;
      protocol?: string;
      recommended?: boolean;
      require_selection: boolean;
      choices: Array<{
        region: string;
        plan: string;
        api_base: string;
        aliases: string[];
      }>;
    };
    api_key_required?: boolean;
    connection_test_supported?: boolean;
    model_selectable?: boolean;
    model_catalog?: ProviderModelsPayload["catalog_kind"];
    request_apis?: ProviderRequestAPI[];
    adapter_request_apis?: ProviderRequestAPI[];
    provider_api_configurable?: boolean;
    supports_output_limit?: boolean;
    codex_fast_mode_supported?: boolean;
    codex_ultrafast_models?: string[];
    api?: ModelAPIConfig | null;
    oauth_account?: string | null;
    oauth_expires_at?: number | null;
    oauth_login_supported?: boolean;
    use_proxy?: boolean;
    advanced_fields?: Array<keyof ModelOverrides | "use_proxy" | "thinking_style" | "region" | "profile">;
    thinking_style?: string | null;
    region?: string | null;
    profile?: string | null;
  }>;
  web_search: {
    provider: string;
    api_key_hint?: string | null;
    base_url?: string | null;
    max_results: number;
    timeout: number;
    providers: Array<{
      name: string;
      label: string;
      credential: "none" | "api_key" | "optional_api_key" | "base_url";
    }>;
  };
  web: {
    enable: boolean;
    use_proxy?: boolean;
    user_agent?: string | null;
    search: Pick<SettingsPayload["web_search"], "max_results" | "timeout">;
    fetch: {
      use_jina_reader: boolean;
    };
  };
  observability?: {
    provider: "langfuse" | string;
    configured: boolean;
    base_url: string;
  };
  image_generation: WireFields<Omit<ImageGenerationSettingsUpdate, "extraHeaders" | "extraBody">> & RequestOverrides & {
    provider_configured: boolean;
    save_dir: string;
    request_overrides_supported?: boolean;
    providers: Array<ProviderInfo & {
      auth_type?: "api_key" | "oauth";
      models?: string[];
      default_model?: string | null;
      uses_images_api?: boolean;
    }>;
  };
  transcription?: WireFields<Omit<TranscriptionSettingsUpdate, "language">> & {
    provider_configured: boolean;
    language: string | null;
    providers: ProviderInfo[];
  };
  runtime: {
    config_path: string;
    workspace_path: string;
    gateway_host: string;
    gateway_port: number;
    dream: {
      schedule: string;
    };
  };
  usage?: {
    days: Array<DailyUsage & {
      date: string;
      sources?: Record<string, DailyUsage>;
    }>;
    revision?: string;
    range_start?: string;
    range_end?: string;
    total_tokens?: number;
    total_tokens_30d?: number;
    total_tokens_365d?: number;
    peak_day_tokens?: number;
    current_streak_days?: number;
    longest_streak_days?: number;
    active_days_30d?: number;
    requests_30d?: number;
    failed_requests_30d?: number;
    reported_tokens_30d?: number;
    estimated_tokens_30d?: number;
    cache_read_tokens_30d?: number;
    cache_read_observed_input_tokens_30d?: number;
    cache_read_rate_30d?: number | null;
    providers_30d?: Array<ModelIdentity & UsageCounters & UsageDetails>;
    model_days_30d?: Array<ModelIdentity & { date: string; total_tokens: number } & Partial<Pick<DailyUsage,
      "measured_output_tokens" | "generation_ms" | "ttft_ms" | "timed_requests"
      | "cache_read_tokens" | "cache_read_observed_input_tokens"
    >>>;
    updated_at?: string | null;
  };
  advanced: WireFields<NetworkSafetySettingsUpdate> & {
    restrict_to_workspace: boolean;
    workspace_sandbox?: WorkspaceScopePayload["sandbox_status"];
    ssrf_whitelist_count: number;
    allow_local_preview_access?: boolean;
    private_service_protection_enabled: boolean;
    mcp_server_count: number;
    exec_enabled: boolean;
    exec_max_runtime_limit?: number;
    exec_sandbox?: string | null;
    exec_sandbox_status?: SandboxCheck;
    exec_path_prepend_set: boolean;
    exec_path_append_set: boolean;
  };
  version?: {
    current: string;
    commit?: string | null;
  };
  environment?: {
    python_version: string;
    os: string;
    os_version: string;
    architecture: string;
  };
  docs?: {
    version: string;
    base_url: string;
    chat_apps_url: string;
    latest_url?: string;
  };
}

export interface WebSearchSettingsUpdate {
  provider: string;
  apiKey?: string;
  baseUrl?: string;
  maxResults?: number;
  timeout?: number;
  useJinaReader?: boolean;
}

export interface NetworkSafetySettingsUpdate {
  webuiAllowLocalServiceAccess: boolean;
  webuiDefaultAccessMode: WebuiDefaultAccessMode;
}

type ModelIdentity = Pick<ModelConfigurationCreate, "provider" | "model">;

export interface ImageGenerationSettingsUpdate extends ModelIdentity, Pick<ModelConfigurationCreate, "extraHeaders" | "extraBody"> {
  enabled: boolean;
  defaultAspectRatio: string;
  defaultImageSize: string;
  maxImagesPerTurn: number;
}

export interface TranscriptionSettingsUpdate extends ModelIdentity {
  enabled: boolean;
  language: string;
  maxDurationSec: number;
  maxUploadMb: number;
}
