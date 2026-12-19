import type { ColorInput } from "@opentui/core"

import type {
  ChannelFeatureInfo,
  CodexFastMode,
  ModelAPIConfig,
  ProviderModelsResult,
  SettingsPayloadSnapshot,
} from "../../client"

export type ConfigPage =
  | "home"
  | "models"
  | "providers"
  | "setup-provider"
  | "setup-connect"
  | "setup-custom-provider"
  | "setup-preset"
  | "setup-model"
  | "setup-done"
  | "channels"
  | "channel-detail"
  | "capabilities"
  | "runtime"
  | "runtime-group"
  | "search"

export type RowTone = "default" | "accent" | "success" | "warning" | "error" | "muted"

export interface ConfigEditorTheme {
  text: ColorInput
  muted: ColorInput
  faint: ColorInput
  accent: ColorInput
  success: ColorInput
  warning: ColorInput
  error: ColorInput
  selectedBackground: ColorInput
}

export interface ConfigEditorOptions {
  apiUrl: () => string
  loadSettings: () => Promise<SettingsPayloadSnapshot>
  loadProviderModels: (provider: string, refresh?: boolean) => Promise<ProviderModelsResult>
  loadChannels: () => Promise<ChannelFeatureInfo[]>
  requestMutation: <T = unknown>(
    action: string,
    payload?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<T>
  openUrl?: (url: string) => boolean | Promise<boolean>
  copyText?: (text: string) => void | Promise<void>
  listenForCallback?: (
    authorizationUrl: string,
    onCallback: (callbackUrl: string) => void,
  ) => (() => void) | null
  onVisibilityChange?: (visible: boolean) => void
  onSettingsUpdated?: (settings: SettingsPayloadSnapshot) => void
  onStartNewChat?: () => void
}

export type ProviderGroupKind = "account" | "api" | "local"

export interface SetupContext {
  fromQuickStart: boolean
  returnPage: ConfigPage
}

export type ProviderTestNotice = { tone: "success" | "warning" | "error"; text: string }
export type SandboxCheckNotice = { tone: "success" | "warning" | "error"; text: string }

export interface ProviderDraft {
  displayName: string
  apiKey: string
  apiKeyEdited: boolean
  apiBase: string
  thinkingStyle: string
  region: string
  profile: string
  useProxy: boolean
  api: ModelAPIConfig | null
  extraHeaders: string
  extraQuery: string
  extraBody: string
  showAdvanced: boolean
}

export interface PresetDraft {
  creating: boolean
  originalName: string | null
  name: string
  nameTouched: boolean
  provider: string
  model: string
  maxTokens: number | "auto"
  maxTokensTouched: boolean
  contextWindowTokens: number
  contextTouched: boolean
  temperature: number
  supportsImages: boolean
  reasoningEffort: string
  codexFastMode: CodexFastMode | null
  api: ModelAPIConfig | null
  extraHeaders: string
  extraQuery: string
  extraBody: string
  makePrimary: boolean
  showAdvanced: boolean
}

export interface ChannelDraft {
  values: Record<string, string>
  touched: Set<string>
  clearedSecrets: Set<string>
  showAdvanced: boolean
  fieldErrors: Record<string, string>
}

export type ConfigRow =
  | { kind: "divider"; label: string }
  | {
      kind: "action"
      id: string
      label: string
      value?: string
      tone?: RowTone
      description: string
      run: () => void
      onLeftRight?: (delta: -1 | 1) => void
      onDelete?: () => void
      onShortcut?: (key: string) => boolean
    }

export interface InputSession {
  label: string
  hint: string
  secret: boolean
  initialValue: string
  onSubmit: (value: string) => string | null | Promise<string | null>
}
