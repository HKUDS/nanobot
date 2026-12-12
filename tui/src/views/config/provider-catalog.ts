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

const PROVIDER_DISPLAY_RANK = new Map([
  "openai_codex", "github_copilot", "xai_grok",
  "openai", "anthropic", "gemini", "deepseek", "openrouter",
  "dashscope", "moonshot", "zhipu", "minimax", "minimax_anthropic",
  "volcengine", "siliconflow", "groq", "mistral",
  "ollama", "lm_studio", "vllm",
].map((name, index) => [name, index]))

const PROVIDER_SEARCH_ALIASES: Record<string, string> = {
  openai_codex: "chatgpt codex oauth openai",
  github_copilot: "copilot github oauth",
  xai_grok: "grok xai x.ai oauth",
  aimlapi_gateway: "AI/ML API aiml",
  anthropic: "claude 克劳德 克勞德",
  deepseek: "深度求索 深度探索",
  zhipu: "智谱 智譜 glm z.ai",
  dashscope: "阿里 通义 通義 千问 千問 qwen",
  moonshot: "月之暗面 kimi",
  kimi_coding: "月之暗面 kimi coding",
  volcengine: "火山引擎 豆包 doubao",
  volcengine_coding_plan: "火山引擎 豆包 doubao",
  minimax: "海螺 稀宇",
  minimax_anthropic: "海螺 稀宇",
  shengsuanyun: "胜算云 勝算雲",
  siliconflow: "硅基流动 矽基流動",
  stepfun: "阶跃星辰 階躍星辰",
  xiaomi_mimo: "小米 mimo",
  longcat: "美团 美團",
  qianfan: "百度 千帆 文心",
  ant_ling: "蚂蚁 螞蟻 百灵 百靈",
  ollama: "local 本地",
  lm_studio: "lmstudio local 本地",
  vllm: "local 本地",
}

export const DEFERRED_MODEL_LIST_PROVIDERS = new Set([
  "aihubmix",
  "aimlapi_gateway",
  "byteplus",
  "byteplus_coding_plan",
  "huggingface",
  "modelscope",
  "novita",
  "openrouter",
  "orcarouter",
  "siliconflow",
  "volcengine",
  "volcengine_coding_plan",
])

export function providerGroup(provider: SettingsProvider): ProviderGroupKind {
  if (provider.authType === "oauth") return "account"
  if (provider.isLocal || provider.modelCatalog === "local") return "local"
  return "api"
}

function normalizeSearchText(value: string): string {
  return value.toLocaleLowerCase().replace(/[\s_.-]+/g, "")
}

export function sortProvidersForDisplay(providers: SettingsProvider[]): SettingsProvider[] {
  return [...providers].sort((left, right) => {
    if (left.configured !== right.configured) return left.configured ? -1 : 1
    const leftRank = PROVIDER_DISPLAY_RANK.get(left.name) ?? Number.MAX_SAFE_INTEGER
    const rightRank = PROVIDER_DISPLAY_RANK.get(right.name) ?? Number.MAX_SAFE_INTEGER
    if (leftRank !== rightRank) return leftRank - rightRank
    return left.label.localeCompare(right.label)
  })
}

export function filterProviders(
  providers: SettingsProvider[],
  query: string,
  group?: ProviderGroupKind | "all",
): SettingsProvider[] {
  const normalized = normalizeSearchText(query.trim())
  const filtered = providers.filter((provider) => {
    if (!provider.modelSelectable) return false
    if (provider.name === "custom") return false
    if (group && group !== "all" && providerGroup(provider) !== group) return false
    if (!normalized) return true
    const haystack = normalizeSearchText(
      `${provider.name} ${provider.label} ${PROVIDER_SEARCH_ALIASES[provider.name] ?? ""}`,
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

export function suggestedPresetName(model: string, existingNames: Iterable<string>): string {
  const segment = model.trim().split("/").filter(Boolean).at(-1) ?? ""
  const base = (segment.toLowerCase() === "default" ? "model" : segment).slice(0, 48).trim()
  if (!base) return ""
  const used = new Set(Array.from(existingNames, (name) => name.toLowerCase()))
  if (!used.has(base.toLowerCase())) return base
  for (let index = 2; ; index += 1) {
    const suffix = ` ${index}`
    const candidate = `${base.slice(0, 48 - suffix.length)}${suffix}`
    if (!used.has(candidate.toLowerCase())) return candidate
  }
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
  id: "codex_fast" | "openai_search" | "grok_x_search"
  label: string
  description: string
  isEnabled(extraBody: Record<string, unknown> | null): boolean
  apply(extraBody: Record<string, unknown> | null, enabled: boolean): {
    extraBody: Record<string, unknown>
    forceResponses?: boolean
  }
}

function isHostedSearchTool(tool: unknown, toolType: "web_search" | "x_search"): boolean {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false
  const configuredType = (tool as Record<string, unknown>).type
  if (typeof configuredType !== "string") return false
  return configuredType === toolType
    || (toolType === "web_search" && configuredType.startsWith("web_search_"))
}

export function providerRequestToggles(provider: SettingsProvider): ProviderRequestToggle[] {
  if (provider.name === "openai_codex") {
    return [{
      id: "codex_fast",
      label: "Fast mode (priority)",
      description: "Faster responses with increased usage (service_tier: priority).",
      isEnabled: (body) => body?.service_tier === "priority",
      apply: (body, enabled) => {
        const next = { ...(body ?? {}) }
        if (enabled) next.service_tier = "priority"
        else if (next.service_tier === "priority") delete next.service_tier
        return { extraBody: next }
      },
    }]
  }
  if (provider.name === "openai" && provider.providerApiConfigurable) {
    return [{
      id: "openai_search",
      label: "OpenAI web search",
      description: "Allow compatible Responses API models to search the web.",
      isEnabled: (body) => Array.isArray(body?.tools) && body.tools.some((t) => isHostedSearchTool(t, "web_search")),
      apply: (body, enabled) => {
        const next = { ...(body ?? {}) }
        const tools = Array.isArray(next.tools)
          ? next.tools.filter((t) => !isHostedSearchTool(t, "web_search"))
          : []
        if (enabled) tools.push({ type: "web_search" })
        if (tools.length > 0) next.tools = tools
        else delete next.tools
        return { extraBody: next, forceResponses: enabled }
      },
    }]
  }
  if (provider.name === "xai_grok") {
    return [{
      id: "grok_x_search",
      label: "X Search",
      description: "Allow supported Grok models to use xAI-hosted X Search.",
      isEnabled: (body) => {
        if (body && Object.prototype.hasOwnProperty.call(body, "tools")) {
          return Array.isArray(body.tools) && body.tools.some((t) => isHostedSearchTool(t, "x_search"))
        }
        return true
      },
      apply: (body, enabled) => {
        const next = { ...(body ?? {}) }
        const tools = Array.isArray(next.tools)
          ? next.tools.filter((t) => !isHostedSearchTool(t, "x_search"))
          : []
        if (enabled) tools.push({ type: "x_search" })
        next.tools = tools
        return { extraBody: next }
      },
    }]
  }
  return []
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

const CONNECTION_ERRORS: Record<string, string> = {
  unauthorized: "Check your API key, region and plan.",
  forbidden: "Check permissions for this region and plan.",
  reenter: "The endpoint changed. Re-enter the key and any saved secrets.",
  invalid: "Check the API URL, key and advanced settings.",
  rateLimited: "Rate limited. Try again later.",
  networkError: "Check the endpoint and proxy settings.",
  timeout: "Connection timed out. Try again.",
  failed: "Connection test failed.",
}

export function providerTestNotice(result: ProviderConnectionTestResult | null): ProviderTestNotice {
  if (result?.verification === "reachable") {
    return { tone: "warning", text: "Endpoint reachable, key unverified." }
  }
  if (result?.verification === "unsupported") {
    return { tone: "warning", text: "This endpoint does not support read-only checks." }
  }
  if (!result?.ok) {
    return {
      tone: "error",
      text: CONNECTION_ERRORS[result?.verification ?? ""] ?? result?.message ?? "Connection test failed.",
    }
  }
  if (result.verification === "verified") return { tone: "success", text: "API key verified." }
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
