import type { CodexFastMode } from '../../../../packages/client-core/sessions'
import type { RuntimeSurface, RuntimeCapabilities } from './bootstrap.js'
import type {
  ProviderOAuthAuthorizationRequired,
  ProviderOAuthPending,
  ModelAPIConfig,
  ModelOptionsCapability,
  ProviderModelsPayload,
  ProviderRequestAPI,
} from './models.js'
import type { WebuiDefaultAccessMode } from './workspaces.js'

type SettingsApplyStatus =
  | 'idle'
  | 'pending'
  | 'applying'
  | 'restarting_engine'
  | 'requires_app_restart'

export type ProviderOAuthLoginResult =
  | SettingsPayload
  | ProviderOAuthAuthorizationRequired
export type ProviderOAuthCompletionResult =
  | SettingsPayload
  | ProviderOAuthPending

export type RuntimeConfigValue = string | number | boolean | string[] | null

export interface SandboxCheck {
  state:
    | 'disabled'
    | 'off'
    | 'unsupported'
    | 'unchecked'
    | 'unavailable'
    | 'passed'
  reason: string
  launcher: string | null
  revision: string
  supported_backend: 'bwrap' | 'seatbelt' | null
}

export interface RestartState {
  requires_restart: boolean
  restart_required_sections: string[]
  restart_required_reasons: string[]
}

interface UsageCounters {
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  cache_read_observed_input_tokens: number
  cache_write_observed_input_tokens: number
  cache_miss_tokens?: number
  cache_unknown_tokens?: number
  total_tokens: number
  requests: number
}

interface UsageDetails {
  reported_tokens: number
  estimated_tokens: number
  reported_requests: number
  estimated_requests: number
  successful_requests: number
  failed_requests: number
  generation_ms: number
  measured_output_tokens: number
  ttft_ms: number
  timed_requests: number
  duration_ms: number
}

type DailyUsage = UsageCounters & Partial<UsageDetails>

export interface SettingsPayload extends RestartState {
  runtime_config?: Record<string, RuntimeConfigValue>
  surface?: RuntimeSurface
  runtime_surface?: RuntimeSurface
  runtime_capabilities?: RuntimeCapabilities
  apply_state?: {
    status: SettingsApplyStatus
    sections: string[]
  }
  agent: {
    model: string
    provider: string
    resolved_provider: string | null
    has_api_key: boolean
    model_preset: string | null
    max_tokens: number | 'auto'
    context_window_tokens: number
    temperature: number
    reasoning_effort: string | null
    supports_images?: boolean
    api?: ModelAPIConfig | null
    timezone: string
    tool_hint_max_length: number
  }
  model_presets: Array<{
    name: string
    active: boolean
    is_default: boolean
    model: string
    provider: string
    resolved_provider?: string | null
    max_tokens: number | 'auto'
    context_window_tokens: number
    temperature: number
    reasoning_effort: string | null
    reasoning_effort_values?: string[]
    codex_fast_mode?: CodexFastMode | null
    model_options?: ModelOptionsCapability
    supports_images?: boolean
    api?: ModelAPIConfig | null
    extra_headers?: Record<string, string> | null
    extra_query?: Record<string, string> | null
    extra_body?: Record<string, unknown> | null
  }>
  model_call_order: string[]
  model_call_order_editable: boolean
  image_fallback_configured?: boolean
  model_configuration_migratable?: boolean
  created_model_preset?: string
  created_provider?: string
  providers: Array<{
    name: string
    label: string
    is_custom?: boolean
    configured: boolean
    auth_type?: 'api_key' | 'oauth'
    is_inference_platform?: boolean
    endpoint_presets?: {
      family?: string
      protocol?: string
      recommended?: boolean
      require_selection: boolean
      choices: Array<{
        region: string
        plan: string
        api_base: string
        aliases: string[]
      }>
    }
    api_key_required?: boolean
    connection_test_supported?: boolean
    api_key_hint?: string | null
    api_base?: string | null
    default_api_base?: string | null
    model_selectable?: boolean
    model_catalog?: ProviderModelsPayload['catalog_kind']
    request_apis?: ProviderRequestAPI[]
    adapter_request_apis?: ProviderRequestAPI[]
    provider_api_configurable?: boolean
    supports_output_limit?: boolean
    codex_fast_mode_supported?: boolean
    codex_ultrafast_models?: string[]
    api?: ModelAPIConfig | null
    oauth_account?: string | null
    oauth_expires_at?: number | null
    oauth_login_supported?: boolean
    use_proxy?: boolean
    advanced_fields?: Array<
      | 'extra_headers'
      | 'extra_body'
      | 'extra_query'
      | 'use_proxy'
      | 'thinking_style'
      | 'region'
      | 'profile'
    >
    extra_headers?: Record<string, string> | null
    extra_body?: Record<string, unknown> | null
    extra_query?: Record<string, string> | null
    thinking_style?: string | null
    region?: string | null
    profile?: string | null
  }>
  web_search: {
    provider: string
    api_key_hint?: string | null
    base_url?: string | null
    max_results: number
    timeout: number
    providers: Array<{
      name: string
      label: string
      credential: 'none' | 'api_key' | 'optional_api_key' | 'base_url'
    }>
  }
  web: {
    enable: boolean
    use_proxy?: boolean
    user_agent?: string | null
    search: {
      max_results: number
      timeout: number
    }
    fetch: {
      use_jina_reader: boolean
    }
  }
  observability?: {
    provider: 'langfuse' | (string & {})
    configured: boolean
    base_url: string
  }
  image_generation: {
    enabled: boolean
    provider: string
    provider_configured: boolean
    model: string
    default_aspect_ratio: string
    default_image_size: string
    max_images_per_turn: number
    save_dir: string
    request_overrides_supported?: boolean
    extra_headers?: Record<string, string> | null
    extra_body?: Record<string, unknown> | null
    providers: Array<{
      name: string
      label: string
      configured: boolean
      auth_type?: 'api_key' | 'oauth'
      api_key_hint?: string | null
      api_base?: string | null
      default_api_base?: string | null
      models?: string[]
      default_model?: string | null
      uses_images_api?: boolean
    }>
  }
  transcription?: {
    enabled: boolean
    provider: string
    provider_configured: boolean
    model: string
    language: string | null
    max_duration_sec: number
    max_upload_mb: number
    providers: Array<{
      name: string
      label: string
      configured: boolean
      api_key_hint?: string | null
      api_base?: string | null
      default_api_base?: string | null
    }>
  }
  runtime: {
    config_path: string
    workspace_path: string
    gateway_host: string
    gateway_port: number
    dream: {
      schedule: string
    }
  }
  usage?: {
    days: Array<
      DailyUsage & {
        date: string
        sources?: Record<string, DailyUsage>
      }
    >
    revision?: string
    range_start?: string
    range_end?: string
    total_tokens?: number
    total_tokens_30d?: number
    total_tokens_365d?: number
    peak_day_tokens?: number
    current_streak_days?: number
    longest_streak_days?: number
    active_days_30d?: number
    requests_30d?: number
    failed_requests_30d?: number
    reported_tokens_30d?: number
    estimated_tokens_30d?: number
    cache_read_tokens_30d?: number
    cache_read_observed_input_tokens_30d?: number
    cache_read_rate_30d?: number | null
    providers_30d?: Array<
      UsageCounters & UsageDetails & { provider: string; model: string }
    >
    model_days_30d?: Array<{
      date: string
      provider: string
      model: string
      total_tokens: number
      measured_output_tokens?: number
      generation_ms?: number
      ttft_ms?: number
      timed_requests?: number
      cache_read_tokens?: number
      cache_read_observed_input_tokens?: number
    }>
    updated_at?: string | null
  }
  advanced: {
    restrict_to_workspace: boolean
    workspace_sandbox?: {
      restrict_to_workspace: boolean
      workspace_root: string
      level: 'off' | 'application' | 'system' | (string & {})
      enforced: boolean
      provider: string
      provider_label: string
      summary: string
    }
    ssrf_whitelist_count: number
    webui_allow_local_service_access: boolean
    allow_local_preview_access?: boolean
    webui_default_access_mode: WebuiDefaultAccessMode
    private_service_protection_enabled: boolean
    mcp_server_count: number
    exec_enabled: boolean
    exec_max_runtime_limit?: number
    exec_sandbox?: string | null
    exec_sandbox_status?: SandboxCheck
    exec_path_prepend_set: boolean
    exec_path_append_set: boolean
  }
  version?: {
    current: string
    commit?: string | null
  }
  environment?: {
    python_version: string
    os: string
    os_version: string
    architecture: string
  }
  docs?: {
    version: string
    base_url: string
    chat_apps_url: string
    latest_url?: string
  }
}

export interface WebSearchSettingsUpdate {
  provider: string
  apiKey?: string
  baseUrl?: string
  maxResults?: number
  timeout?: number
  useJinaReader?: boolean
}

export interface NetworkSafetySettingsUpdate {
  webuiAllowLocalServiceAccess: boolean
  webuiDefaultAccessMode: WebuiDefaultAccessMode
}

export interface ImageGenerationSettingsUpdate {
  enabled: boolean
  provider: string
  model: string
  defaultAspectRatio: string
  defaultImageSize: string
  maxImagesPerTurn: number
  extraHeaders?: string
  extraBody?: string
}

export interface TranscriptionSettingsUpdate {
  enabled: boolean
  provider: string
  model: string
  language: string
  maxDurationSec: number
  maxUploadMb: number
}

export type ModelPreset = SettingsPayload['model_presets'][number]
export type ProviderRow = SettingsPayload['providers'][number]
export type ProviderEndpoint = NonNullable<
  ProviderRow['endpoint_presets']
>['choices'][number]

/**
 * Another nanobot whose data lies on the gateway's computer.
 */
export interface LocalProfile {
  id: string
  name: string
  path: string
  workspace: string
  chats: number
  models: boolean
}
