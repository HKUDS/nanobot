import type { CodexFastMode } from '../../../../packages/client-core/sessions'

export interface ModelOptionsCapability {
  reasoning_effort: { default: string | null; values: string[] }
  codex_fast_mode?: {
    default: CodexFastMode
    ultrafast_supported?: boolean
  }
}

export type ModelRequestAPI =
  | 'chat_completions'
  | 'responses'
  | 'anthropic_messages'

export interface ModelAPIConfig {
  supported_apis: ModelRequestAPI[]
  preferred_api?: ModelRequestAPI | null
}

export type ProviderRequestAPI =
  | 'chat_completions'
  | 'responses'
  | 'anthropic_messages'
  | 'bedrock_converse'
  | 'transcription'

export interface AutomaticModelAPIPayload {
  provider: string
  api: ProviderRequestAPI
}

interface ProviderModelInfo {
  id: string
  label?: string | null
  description?: string | null
  owned_by?: string | null
  context_window?: number | null
  max_output_tokens?: number
  input_modalities?: string[]
  output_modalities?: string[]
  reasoning_efforts?: string[]
  default_reasoning_effort?: string
  supports_backend_search?: boolean
  supports_ultrafast?: boolean | null
  api?: ModelAPIConfig | null
}

export interface ProviderModelsPayload {
  provider: string
  label: string
  status:
    | 'available'
    | 'unsupported'
    | 'not_configured'
    | 'auth_error'
    | 'missing_api_base'
    | 'error'
  catalog_kind:
    | 'builtin'
    | 'hybrid'
    | 'official'
    | 'catalog'
    | 'local'
    | 'custom'
    | 'unsupported'
  source?: 'remote' | 'cache' | 'stale' | 'fallback'
  error_kind?: 'auth_required' | 'unavailable' | null
  models: ProviderModelInfo[]
  model_count: number
  message?: string | null
  fetched_at?: number
}

export interface ProviderConnectionTestRequest {
  api?: ModelAPIConfig | null
  extraHeaders?: string
  extraQuery?: string
  provider: string
  apiKey?: string
  apiBase?: string
  use_proxy?: boolean
}

export interface ProviderConnectionTestPayload {
  verification?:
    | 'verified'
    | 'reachable'
    | 'unauthorized'
    | 'forbidden'
    | 'rateLimited'
    | 'unsupported'
    | 'invalid'
    | 'reenter'
    | 'networkError'
    | 'timeout'
    | 'failed'
    | null
  provider: string
  status:
    | 'ok'
    | 'auth_error'
    | 'not_configured'
    | 'missing_api_base'
    | 'unsupported'
    | 'error'
  ok: boolean
  model_count: number
  message?: string | null
}

export interface ProviderOAuthAuthorizationRequired {
  status: 'authorization_required'
  provider: string
  flow_id: string
  authorization_url: string
  expires_in: number
  completion_input?: 'authorization_code' | 'callback_url' | 'device_code'
  user_code?: string
}

export interface ProviderOAuthPending {
  status: 'pending'
  provider: string
  flow_id: string
}

export interface ModelGenerationSettings {
  maxTokens?: number | 'auto'
  contextWindowTokens?: number
  temperature?: number
  reasoningEffort?: string | null
  codexFastMode?: CodexFastMode | null
  supportsImages?: boolean
  api?: ModelAPIConfig | null
  extraHeaders?: string
  extraQuery?: string
  extraBody?: string
}

export interface ModelConfigurationCreate extends ModelGenerationSettings {
  name: string
  provider: string
  model: string
}

export interface ModelConfigurationUpdate extends ModelGenerationSettings {
  name: string
  newName?: string
  provider?: string
  model?: string
}

export interface ProviderSettingsUpdate {
  provider: string
  displayName?: string
  apiKey?: string
  apiBase?: string
  api?: ModelAPIConfig | null
  use_proxy?: boolean
  extraHeaders?: string
  extraBody?: string
  extraQuery?: string
  thinkingStyle?: string
  region?: string
  profile?: string
}

export interface ProviderCreationUpdate {
  name: string
  apiKey?: string
  apiBase: string
  api?: ModelAPIConfig | null
  use_proxy?: boolean
  extraHeaders?: string
  extraBody?: string
  extraQuery?: string
  thinkingStyle?: string
}

export type ProviderModel = ProviderModelsPayload['models'][number]

export interface ModelTrial {
  status: 'ok' | 'error'
  /**
   * What the model said, or what went wrong.
   */
  message: string
  elapsed_seconds?: number
}
