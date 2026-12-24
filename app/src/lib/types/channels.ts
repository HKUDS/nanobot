import type { RestartState } from './settings.js'

export interface NanobotFeatureInfo {
  name: string
  display_name: string
  capabilities?: string[]
  settings_visible?: boolean
  webui?: string
  type: 'channel' | 'feature' | (string & {})
  enabled: boolean
  running?: boolean
  runtime_status?: ChannelRuntimeStatus
  runtime_error?: string
  configured?: boolean
  config_values?: Record<string, string>
  configured_fields?: string[]
  setup?: ChannelSetupContract
  instances?: NanobotChannelInstanceInfo[]
  installed: boolean
  requires_dependencies?: boolean
  dependencies?: string[]
  ready: boolean
  status: 'enabled' | 'missing_dependency' | 'not_enabled' | (string & {})
  install_supported: boolean
  requires_restart: boolean
  restart_pending?: boolean
}

export interface ChannelSetupContractField {
  key: string
  field: string
  kind:
    | 'string'
    | 'secret'
    | 'int'
    | 'bool'
    | 'list'
    | 'enum'
    | (string & {})
  choices: string[]
  required: boolean
  default_value?: string
  inheritable?: boolean
}

export interface ChannelSetupContract {
  fields: ChannelSetupContractField[]
  requirements?: ChannelSetupContractRequirement[]
  official_url?: string
  verifies_connection?: boolean
}

interface ChannelSetupContractRequirement {
  alternatives: string[][]
}

export interface NanobotChannelInstanceInfo {
  id: string
  name: string
  display_name?: string
  avatar_url?: string
  enabled: boolean
  running?: boolean
  runtime_status?: ChannelRuntimeStatus
  runtime_error?: string
  configured: boolean
  config_values: Record<string, string>
  configured_fields: string[]
}

export type ChannelRuntimeStatus =
  | 'running'
  | 'starting'
  | 'failed'
  | 'stopped'
  | (string & {})

export interface NanobotFeaturesPayload extends Partial<RestartState> {
  features: NanobotFeatureInfo[]
  enabled_count: number
  last_action?: {
    ok: boolean
    message: string
    enabled?: boolean
    hot_reload?: boolean
  }
}

type ChannelSetupStatus =
  | 'connected'
  | 'configured'
  | 'needs_setup'
  | 'invalid'
  | 'unsupported'
  | (string & {})

type ChannelValidationCheckStatus =
  | 'pass'
  | 'warn'
  | 'fail'
  | 'skipped'
  | (string & {})

interface ChannelValidationCheck {
  id: string
  label: string
  status: ChannelValidationCheckStatus
  message?: string
  action_url?: string
}

interface ChannelIdentity {
  name?: string
  workspace?: string
  account?: string
  avatar_url?: string
}

export interface ChannelValidationPayload {
  name: string
  status: ChannelSetupStatus
  checks: ChannelValidationCheck[]
  identity?: ChannelIdentity
  missing_fields: string[]
  can_enable: boolean
  requires_restart: boolean
  checked_at?: string
  message?: string
}

export interface PairingRequestInfo {
  code: string
  channel: string
  sender_id: string
  created_at_ms?: number | null
  expires_at_ms?: number | null
  expires_in_seconds?: number | null
  delivery_status?: 'sending' | 'sent' | 'failed'
}

export interface PairingPayload {
  requests: PairingRequestInfo[]
  last_action?: {
    ok: boolean
    action: 'approve' | 'deny' | (string & {})
    message: string
    code?: string
    channel?: string
    sender_id?: string
  }
}

type ChannelConnectStatus =
  | 'pending'
  | 'succeeded'
  | 'expired'
  | 'cancelled'
  | 'failed'

export interface ChannelConnectPayload {
  session_id: string
  instance_id?: string
  status: ChannelConnectStatus
  message?: string
  qr_url?: string
  interval_ms?: number
  expires_at_ms?: number
  retrying?: boolean
  authorization_url?: string
  /**
   * The phone shows a number that has to be entered here.
   */
  challenge?: string
  verification_failed?: boolean
  nanobot_features?: NanobotFeaturesPayload
}

export interface ChannelConfigurePayload {
  name: string
  saved: boolean
  saved_keys?: string[]
  nanobot_features?: NanobotFeaturesPayload
}

/**
 * A place a channel is connected to, such as a workspace.
 */
export interface ChannelAccount {
  organization_id: string
  organization_name: string
  authorization_status:
    | 'authorized'
    | 'missing_scopes'
    | 'refresh_required'
    | (string & {})
}

export interface ChannelAccounts {
  installations: ChannelAccount[]
  webhook_url?: string
  redirect_uri?: string
}

export interface ChannelMember {
  id: string
  name: string
  teams: string[]
  allowed: boolean
}

export interface ChannelMembers {
  members: ChannelMember[]
  legacy_allow_all?: boolean
}
