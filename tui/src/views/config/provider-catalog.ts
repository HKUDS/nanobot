import type {
  ModelProbeResult,
  OAuthAccessStatus,
  OAuthAuthorizationFlow,
  ProviderConnectionTestResult,
  ProviderModelItem,
  ProviderModelsResult,
  SettingsModelPreset,
  SettingsProvider,
} from "../../client"
import type { ProviderGroupKind, ProviderTestNotice } from "./types"
import {
  COMBINED_PROVIDER_DISPLAY_RANK,
  DEFERRED_MODEL_LIST_PROVIDERS,
  PROVIDER_SEARCH_ALIASES,
  applyProviderRequestOption,
  isProviderRequestOptionEnabled,
  normalizeProviderSearchText,
  providerDisplayRank,
  providerRequestOptions,
  providerSearchAlias,
  suggestedPresetName,
  type ProviderRequestOptionId,
} from "../../../../packages/client-events/provider-catalog"

export { DEFERRED_MODEL_LIST_PROVIDERS, suggestedPresetName }

const TUI_PROVIDER_SEARCH_ALIASES: Readonly<Record<string, string>> = {
  ...PROVIDER_SEARCH_ALIASES,
  openai_codex: "chatgpt codex oauth openai",
  github_copilot: "copilot github oauth",
  xai_grok: "grok xai x.ai oauth",
  aimlapi_gateway: `${PROVIDER_SEARCH_ALIASES.aimlapi_gateway} aiml`,
  ollama: "local 本地",
  lm_studio: "lmstudio local 本地",
  vllm: "local 本地",
}

export function providerGroup(provider: SettingsProvider): ProviderGroupKind {
  if (provider.authType === "oauth") return "account"
  if (provider.isLocal || provider.modelCatalog === "local") return "local"
  return "api"
}

export function sortProvidersForDisplay(providers: SettingsProvider[]): SettingsProvider[] {
  return [...providers].sort((left, right) => {
    if (left.configured !== right.configured) return left.configured ? -1 : 1
    const leftRank = providerDisplayRank(left.name, COMBINED_PROVIDER_DISPLAY_RANK)
    const rightRank = providerDisplayRank(right.name, COMBINED_PROVIDER_DISPLAY_RANK)
    if (leftRank !== rightRank) return leftRank - rightRank
    return left.label.localeCompare(right.label)
  })
}

export function filterProviders(
  providers: SettingsProvider[],
  query: string,
  group?: ProviderGroupKind | "all",
): SettingsProvider[] {
  const normalized = normalizeProviderSearchText(query.trim())
  const filtered = providers.filter((provider) => {
    if (!provider.modelSelectable) return false
    if (provider.name === "custom") return false
    if (group && group !== "all" && providerGroup(provider) !== group) return false
    if (!normalized) return true
    const haystack = normalizeProviderSearchText(
      `${provider.name} ${provider.label} ${providerSearchAlias(provider.name, TUI_PROVIDER_SEARCH_ALIASES)}`,
    )
    return haystack.includes(normalized)
  })
  return sortProvidersForDisplay(filtered)
}

export function providerStatusBadge(
  provider: SettingsProvider,
  access?: OAuthAccessStatus | null,
  nowMs = Date.now(),
): { text: string; tone: "success" | "warning" | "error" | "muted" } {
  if (provider.authType === "oauth") {
    if (access === "checking") return { text: "Checking…", tone: "muted" }
    if (access === "available") return { text: "Available", tone: "success" }
    if (access === "signin_required") return { text: "Sign in again", tone: "error" }
    if (access === "unreachable") return { text: "Network error", tone: "warning" }
    if (access === "error") return { text: "Check failed", tone: "warning" }
    if (provider.oauthExpiresAt !== null && provider.oauthExpiresAt <= nowMs && !provider.configured) {
      return { text: "Token expired", tone: "warning" }
    }
    if (provider.configured) {
      return { text: provider.oauthAccount ? `Signed in (${provider.oauthAccount})` : "Signed in", tone: "success" }
    }
    return { text: "Account sign-in", tone: "muted" }
  }
  if (provider.configured) {
    if (provider.isCustom) return { text: "Custom   Configured", tone: "success" }
    if (provider.apiKeyHint) return { text: `Configured (${provider.apiKeyHint})`, tone: "success" }
    if (provider.apiBase) return { text: "Configured", tone: "success" }
    return { text: "Configured", tone: "success" }
  }
  if (provider.isLocal) return { text: "Local server", tone: "muted" }
  if (provider.apiBaseRequired) return { text: "Endpoint & key", tone: "muted" }
  return { text: "API key", tone: "muted" }
}

export function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "-"
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}m`
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`
  if (tokens >= 1_000 && tokens % 1_000 === 0) return `${tokens / 1_000}k`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}k`
  return String(tokens)
}

export function parseContextWindow(raw: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(raw.trim())
  if (!match) return null
  const num = match[1]
  const unit = (match[2] ?? "").toLowerCase()
  const exponent = unit === "k" ? 3 : unit === "m" ? 6 : 0
  const parsed = Number(`${num}e${exponent}`)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

export function reasoningEffortChoices(
  modelInfo: ProviderModelItem | null,
  existingPreset?: SettingsModelPreset | null,
): string[] {
  if (modelInfo && modelInfo.reasoningEfforts.length > 0) {
    return ["", ...modelInfo.reasoningEfforts]
  }
  if (existingPreset && existingPreset.reasoningEffortValues.length > 0) {
    const cleaned = existingPreset.reasoningEffortValues.filter((v) => v !== "")
    return cleaned.length > 0 ? ["", ...cleaned] : [""]
  }
  return ["", "low", "medium", "high"]
}

export function codexSupportsUltrafast(provider: SettingsProvider | null, model: string): boolean {
  if (!provider?.codexFastModeSupported) return false
  const stripped = model.trim().toLowerCase().replace(/^openai[-_]codex\//, "")
  return provider.codexUltrafastModels.includes(stripped)
}

export interface ProviderRequestToggle {
  id: ProviderRequestOptionId
  label: string
  description: string
  isEnabled(extraBody: Record<string, unknown> | null): boolean
  apply(extraBody: Record<string, unknown> | null, enabled: boolean): {
    extraBody: Record<string, unknown>
    forceResponses?: boolean
  }
}

const TUI_REQUEST_TOGGLE_COPY: Record<ProviderRequestOptionId, {
  label: string
  description: string
}> = {
  codex_fast: {
    label: "Fast mode (priority)",
    description: "Faster responses with increased usage (service_tier: priority).",
  },
  openai_search: {
    label: "OpenAI web search",
    description: "Allow compatible Responses API models to search the web.",
  },
  grok_x_search: {
    label: "X Search",
    description: "Allow supported Grok models to use xAI-hosted X Search.",
  },
}

export function providerRequestToggles(provider: SettingsProvider): ProviderRequestToggle[] {
  return providerRequestOptions(provider.name, provider.providerApiConfigurable).map((option) => ({
    id: option.id,
    ...TUI_REQUEST_TOGGLE_COPY[option.id],
    isEnabled: (body) => isProviderRequestOptionEnabled(option, body),
    apply: (body, enabled) => applyProviderRequestOption(option, body, enabled),
  }))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function decodeOAuthAuthorization(payload: unknown): OAuthAuthorizationFlow | null {
  if (!isRecord(payload) || payload.status !== "authorization_required") return null
  const { provider, flow_id, authorization_url, completion_input, user_code } = payload
  if (typeof provider !== "string" || typeof flow_id !== "string" || typeof authorization_url !== "string") {
    return null
  }
  try {
    const parsed = new URL(authorization_url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
  } catch {
    return null
  }
  if (
    completion_input !== "callback_url"
    && completion_input !== "device_code"
    && completion_input !== "authorization_code"
  ) {
    return null
  }
  return {
    provider,
    flowId: flow_id,
    authorizationUrl: authorization_url,
    completionInput: completion_input,
    userCode: typeof user_code === "string" && user_code.trim() ? user_code.trim() : null,
  }
}

export function decodeProviderConnectionTest(payload: unknown): ProviderConnectionTestResult | null {
  if (!isRecord(payload)) return null
  return {
    ok: payload.ok === true,
    verification: typeof payload.verification === "string" ? payload.verification : null,
    modelCount: typeof payload.model_count === "number" ? payload.model_count : 0,
    message: typeof payload.message === "string" ? payload.message : null,
  }
}

export function providerTestNotice(result: ProviderConnectionTestResult | null): ProviderTestNotice {
  switch (result?.verification) {
    case "verified": return { tone: "success", text: "API key verified." }
    case "reachable": return { tone: "warning", text: "Endpoint reachable, key unverified." }
    case "unsupported": return { tone: "warning", text: "This endpoint does not support read-only checks." }
    case "reenter": return { tone: "error", text: "The endpoint changed. Re-enter the key and any saved secrets." }
    case "unauthorized": return { tone: "error", text: "Check your API key, region and plan." }
  }
  if (!result?.ok) return { tone: "error", text: result?.message || "Connection test failed." }
  const text = result.modelCount > 0
    ? `Connected (${result.modelCount} models available)`
    : (result.message || "Connected")
  return { tone: "success", text }
}

export function oauthStatusFromCatalog(
  result: ProviderModelsResult,
): Exclude<OAuthAccessStatus, "checking"> {
  if (result.errorKind === "auth_required" || result.status === "auth_error") {
    return "signin_required"
  }
  if (result.source === "remote") {
    return "available"
  }
  if (
    result.errorKind === "unavailable"
    || result.status === "error"
    || result.source === "fallback"
    || result.source === "stale"
  ) {
    return "unreachable"
  }
  return result.status === "available" ? "available" : "error"
}

export function decodeModelProbeResult(payload: unknown): ModelProbeResult {
  if (isRecord(payload)) {
    const status = payload.status === "ok" ? "ok" : "error"
    const message = typeof payload.message === "string" ? payload.message : "No reply received."
    const elapsedSeconds = typeof payload.elapsed_seconds === "number" ? payload.elapsed_seconds : null
    return { status, message, elapsedSeconds }
  }
  return { status: "error", message: "Invalid probe response.", elapsedSeconds: null }
}
