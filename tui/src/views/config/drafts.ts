import type {
  ChannelFeatureInfo,
  ChannelSetupField,
  ChannelValidationResult,
  ModelAPIConfig,
  ProviderModelItem,
  SettingsModelPreset,
  SettingsPayloadSnapshot,
  SettingsProvider,
} from "../../client"
import { suggestedPresetName } from "./provider-catalog"
import type { ChannelDraft, PresetDraft, ProviderDraft } from "./types"

function jsonObjectToText(value: Record<string, unknown> | null | undefined): string {
  if (!value || Object.keys(value).length === 0) return ""
  return JSON.stringify(value, null, 2)
}

function parseOptionalJsonObject(
  raw: string,
  fieldLabel: string,
): { ok: true; value: Record<string, unknown> | null } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: null }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: `${fieldLabel} must be a JSON object` }
    }
    return { ok: true, value: parsed as Record<string, unknown> }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? `${fieldLabel}: ${err.message}` : `${fieldLabel} must be valid JSON`,
    }
  }
}

export function providerDraftFromRow(provider: SettingsProvider): ProviderDraft {
  return {
    displayName: provider.label,
    apiKey: "",
    apiKeyEdited: false,
    apiBase: provider.apiBase ?? (provider.isLocal ? provider.defaultApiBase ?? "" : ""),
    thinkingStyle: provider.thinkingStyle ?? "",
    region: provider.region ?? "",
    profile: provider.profile ?? "",
    useProxy: provider.useProxy,
    api: provider.api ? { ...provider.api, supported_apis: [...provider.api.supported_apis] } : null,
    extraHeaders: jsonObjectToText(provider.extraHeaders),
    extraQuery: jsonObjectToText(provider.extraQuery),
    extraBody: jsonObjectToText(provider.extraBody),
    showAdvanced: false,
  }
}

export function emptyCustomProviderDraft(): ProviderDraft {
  return {
    displayName: "",
    apiKey: "",
    apiKeyEdited: true,
    apiBase: "",
    thinkingStyle: "",
    region: "",
    profile: "",
    useProxy: false,
    api: null,
    extraHeaders: "",
    extraQuery: "",
    extraBody: "",
    showAdvanced: false,
  }
}

export function buildProviderUpdatePayload(
  provider: SettingsProvider,
  draft: ProviderDraft,
): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } {
  if (provider.authType === "oauth") {
    const body = parseOptionalJsonObject(draft.extraBody, "Extra body")
    if (!body.ok) return body
    return {
      ok: true,
      payload: {
        provider: provider.name,
        use_proxy: draft.useProxy,
        extra_body: draft.extraBody.trim() ? JSON.stringify(body.value) : "",
      },
    }
  }

  const trimmedBase = draft.apiBase.trim()
  if (trimmedBase && !/^https?:\/\//i.test(trimmedBase)) {
    return { ok: false, error: "API base URL must start with http:// or https://" }
  }
  if (provider.apiBaseRequired && !trimmedBase) {
    return { ok: false, error: "API base URL is required for this provider." }
  }
  if (provider.apiKeyRequired && !provider.apiKeyHint && !draft.apiKey.trim()) {
    return { ok: false, error: "Enter an API key before saving." }
  }
  if (provider.apiKeyRequired && draft.apiKeyEdited && !draft.apiKey.trim()) {
    return { ok: false, error: "Enter an API key (or cancel clearing it)." }
  }

  const headers = parseOptionalJsonObject(draft.extraHeaders, "Extra headers")
  if (!headers.ok) return headers
  const query = parseOptionalJsonObject(draft.extraQuery, "Extra query")
  if (!query.ok) return query
  const body = parseOptionalJsonObject(draft.extraBody, "Extra body")
  if (!body.ok) return body

  const payload: Record<string, unknown> = {
    provider: provider.name,
    api_base: trimmedBase,
  }
  if (draft.apiKeyEdited) payload.api_key = draft.apiKey.trim()
  if (provider.isCustom) {
    const name = draft.displayName.trim()
    if (!name) return { ok: false, error: "Provider name is required." }
    payload.display_name = name
  }
  if (provider.providerApiConfigurable) {
    payload.api = draft.api ? JSON.stringify(draft.api) : ""
  }
  const fields = new Set(provider.advancedFields)
  if (fields.has("use_proxy")) payload.use_proxy = draft.useProxy
  if (fields.has("region")) payload.region = draft.region.trim()
  if (fields.has("profile")) payload.profile = draft.profile.trim()
  if (fields.has("thinking_style")) payload.thinking_style = draft.thinkingStyle.trim()
  if (fields.has("extra_headers")) payload.extra_headers = draft.extraHeaders.trim() ? JSON.stringify(headers.value) : ""
  if (fields.has("extra_query")) payload.extra_query = draft.extraQuery.trim() ? JSON.stringify(query.value) : ""
  if (fields.has("extra_body")) payload.extra_body = draft.extraBody.trim() ? JSON.stringify(body.value) : ""
  return { ok: true, payload }
}

export function buildCustomProviderCreatePayload(
  draft: ProviderDraft,
): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } {
  const name = draft.displayName.trim()
  if (!name) return { ok: false, error: "Enter a display name for the custom provider." }
  const apiBase = draft.apiBase.trim()
  if (!apiBase) return { ok: false, error: "Enter an API base URL (e.g. https://api.example.com/v1)." }
  if (!/^https?:\/\//i.test(apiBase)) {
    return { ok: false, error: "API base URL must start with http:// or https://" }
  }
  const headers = parseOptionalJsonObject(draft.extraHeaders, "Extra headers")
  if (!headers.ok) return headers
  const query = parseOptionalJsonObject(draft.extraQuery, "Extra query")
  if (!query.ok) return query
  const body = parseOptionalJsonObject(draft.extraBody, "Extra body")
  if (!body.ok) return body
  return {
    ok: true,
    payload: {
      name,
      api_base: apiBase,
      api_key: draft.apiKey.trim(),
      use_proxy: draft.useProxy,
      ...(draft.thinkingStyle.trim() ? { thinking_style: draft.thinkingStyle.trim() } : {}),
      ...(draft.api ? { api: JSON.stringify(draft.api) } : {}),
      ...(headers.value ? { extra_headers: JSON.stringify(headers.value) } : {}),
      ...(query.value ? { extra_query: JSON.stringify(query.value) } : {}),
      ...(body.value ? { extra_body: JSON.stringify(body.value) } : {}),
    },
  }
}

export function buildProviderTestPayload(
  provider: SettingsProvider | null,
  draft: ProviderDraft,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    provider: provider ? provider.name : "custom",
    api_base: draft.apiBase.trim(),
    use_proxy: draft.useProxy,
  }
  if (!provider || provider.providerApiConfigurable) {
    payload.api = draft.api ? JSON.stringify(draft.api) : ""
  }
  const fields = provider ? new Set(provider.advancedFields) : null
  if (!fields || fields.has("extra_headers")) payload.extra_headers = draft.extraHeaders.trim()
  if (!fields || fields.has("extra_query")) payload.extra_query = draft.extraQuery.trim()
  if (draft.apiKeyEdited && draft.apiKey.trim()) payload.api_key = draft.apiKey.trim()
  return payload
}

export function createNewPresetDraft(
  settings: SettingsPayloadSnapshot,
  providerName: string,
  options: { makePrimary?: boolean } = {},
): PresetDraft {
  const namedPresets = settings.modelPresets.filter((p) => !p.isDefault)
  const primary = namedPresets.find((p) => p.name === settings.modelCallOrder[0]) ?? null
  return {
    creating: true,
    originalName: null,
    name: "",
    nameTouched: false,
    provider: providerName,
    model: "",
    maxTokens: primary?.maxTokens ?? settings.agent.maxTokens,
    maxTokensTouched: false,
    contextWindowTokens: primary?.contextWindowTokens ?? settings.agent.contextWindowTokens,
    contextTouched: false,
    temperature: primary?.temperature ?? settings.agent.temperature,
    supportsImages: true,
    reasoningEffort: "",
    codexFastMode: null,
    api: null,
    extraHeaders: "",
    extraQuery: "",
    extraBody: "",
    makePrimary: options.makePrimary ?? (namedPresets.length === 0),
    showAdvanced: false,
  }
}

export function presetDraftFromExisting(
  settings: SettingsPayloadSnapshot,
  preset: SettingsModelPreset,
): PresetDraft {
  const isPrimary = settings.modelCallOrder[0] === preset.name || preset.active
  return {
    creating: false,
    originalName: preset.name,
    name: preset.name,
    nameTouched: true,
    provider: preset.provider,
    model: preset.model,
    maxTokens: preset.maxTokens,
    maxTokensTouched: true,
    contextWindowTokens: preset.contextWindowTokens,
    contextTouched: true,
    temperature: preset.temperature,
    supportsImages: preset.supportsImages,
    reasoningEffort: preset.reasoningEffort ?? "",
    codexFastMode: preset.codexFastMode,
    api: preset.api ? { ...preset.api, supported_apis: [...preset.api.supported_apis] } : null,
    extraHeaders: jsonObjectToText(preset.extraHeaders),
    extraQuery: jsonObjectToText(preset.extraQuery),
    extraBody: jsonObjectToText(preset.extraBody),
    makePrimary: isPrimary,
    showAdvanced: false,
  }
}

export function applySelectedModelToPresetDraft(
  draft: PresetDraft,
  modelId: string,
  info: ProviderModelItem | null,
  existingPresetNames: string[],
): PresetDraft {
  const next: PresetDraft = { ...draft, model: modelId }
  if (draft.creating && !draft.nameTouched) {
    next.name = suggestedPresetName(modelId, existingPresetNames)
  }
  if (draft.creating && !draft.contextTouched && info?.contextWindow && info.contextWindow > 0) {
    next.contextWindowTokens = info.contextWindow
  }
  if (draft.creating && !draft.maxTokensTouched && draft.maxTokens !== "auto" && info?.maxOutputTokens && info.maxOutputTokens > 0) {
    next.maxTokens = Math.min(draft.maxTokens, info.maxOutputTokens)
  }
  if (draft.creating && info?.inputModalities) {
    next.supportsImages = info.inputModalities.includes("image")
  }
  if (info?.reasoningEfforts.length) {
    if (next.reasoningEffort && !info.reasoningEfforts.includes(next.reasoningEffort)) {
      next.reasoningEffort = info.defaultReasoningEffort ?? ""
    }
  }
  if (modelId !== draft.model) {
    next.api = null
  }
  return next
}

function validatePresetDraft(
  draft: PresetDraft,
  existingPresetNames: string[],
): string | null {
  const name = draft.name.trim()
  if (!name) return "Preset name is required."
  if (name.toLowerCase() === "default") return 'Preset name "default" is reserved.'
  if (name.length > 48) return "Preset name must be 48 characters or fewer."
  const conflict = existingPresetNames.some(
    (existing) => existing !== draft.originalName && existing.toLowerCase() === name.toLowerCase(),
  )
  if (conflict) return `A preset named "${name}" already exists.`
  if (!draft.provider.trim()) return "Choose a provider first."
  if (!draft.model.trim()) return "Choose or enter a model ID first."
  if (draft.maxTokens !== "auto" && (!Number.isSafeInteger(draft.maxTokens) || draft.maxTokens <= 0)) {
    return "Max output tokens must be a positive integer."
  }
  if (!Number.isSafeInteger(draft.contextWindowTokens) || draft.contextWindowTokens <= 0) {
    return "Context window must be a positive integer."
  }
  if (!Number.isFinite(draft.temperature) || draft.temperature < 0 || draft.temperature > 2) {
    return "Temperature must be between 0 and 2."
  }
  return null
}

export function buildPresetMutationPayload(
  draft: PresetDraft,
  settings: SettingsPayloadSnapshot,
): { ok: true; action: string; payload: Record<string, unknown> } | { ok: false; error: string } {
  const existing = settings.modelPresets.filter((p) => !p.isDefault).map((p) => p.name)
  const err = validatePresetDraft(draft, existing)
  if (err) return { ok: false, error: err }

  const headers = parseOptionalJsonObject(draft.extraHeaders, "Extra headers")
  if (!headers.ok) return headers
  const query = parseOptionalJsonObject(draft.extraQuery, "Extra query")
  if (!query.ok) return query
  const body = parseOptionalJsonObject(draft.extraBody, "Extra body")
  if (!body.ok) return body

  const base: Record<string, unknown> = {
    provider: draft.provider.trim(),
    model: draft.model.trim(),
    max_tokens: draft.maxTokens,
    context_window_tokens: draft.contextWindowTokens,
    temperature: draft.temperature,
    reasoning_effort: draft.reasoningEffort.trim(),
    supports_images: draft.supportsImages,
    include_usage: "false",
  }
  if (draft.codexFastMode !== null) base.codex_fast_mode = draft.codexFastMode
  if (draft.api !== null) base.api = JSON.stringify(draft.api)
  if (draft.extraHeaders.trim()) base.extra_headers = JSON.stringify(headers.value)
  if (draft.extraQuery.trim()) base.extra_query = JSON.stringify(query.value)
  if (draft.extraBody.trim()) base.extra_body = JSON.stringify(body.value)

  if (draft.creating) {
    return {
      ok: true,
      action: "settings.model_configuration.create",
      payload: {
        ...base,
        name: draft.name.trim(),
        append_to_order: "true",
      },
    }
  }
  const original = draft.originalName ?? draft.name.trim()
  const payload: Record<string, unknown> = {
    ...base,
    name: original,
    ...(draft.name.trim() !== original ? { new_name: draft.name.trim() } : {}),
    ...(draft.api === null ? { api: "" } : {}),
    ...(draft.codexFastMode === null ? { codex_fast_mode: "" } : {}),
    extra_headers: draft.extraHeaders.trim() ? JSON.stringify(headers.value) : "",
    extra_query: draft.extraQuery.trim() ? JSON.stringify(query.value) : "",
    extra_body: draft.extraBody.trim() ? JSON.stringify(body.value) : "",
  }
  return {
    ok: true,
    action: "settings.model_configuration.update",
    payload,
  }
}

export function channelDraftFromFeature(channel: ChannelFeatureInfo): ChannelDraft {
  const values: Record<string, string> = {}
  for (const field of channel.setupFields) {
    values[field.key] = channel.configValues[field.key] ?? field.defaultValue ?? ""
  }
  return {
    values,
    touched: new Set(),
    clearedSecrets: new Set(),
    showAdvanced: false,
    fieldErrors: {},
  }
}

export function buildChannelSubmitValues(
  channel: ChannelFeatureInfo,
  draft: ChannelDraft,
): Record<string, string> {
  const configured = new Set(channel.configuredFields)
  const out: Record<string, string> = {}
  for (const field of channel.setupFields) {
    const val = draft.values[field.key] ?? ""
    if (field.kind === "secret") {
      if (draft.clearedSecrets.has(field.key)) out[field.key] = ""
      else if (draft.touched.has(field.key) && val.trim()) out[field.key] = val.trim()
      else if (!configured.has(field.key) && val.trim()) out[field.key] = val.trim()
    } else if (draft.touched.has(field.key) || val !== (channel.configValues[field.key] ?? "")) {
      out[field.key] = val
    } else if (val) {
      out[field.key] = val
    }
  }
  return out
}

interface ParsedValidationCheck {
  id: string
  status: string
  message: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function findSetupField(
  setupFields: readonly ChannelSetupField[],
  target: string,
): ChannelSetupField | undefined {
  return setupFields.find((field) => field.key === target || field.field === target)
}

export function decodeChannelValidationResult(
  payload: unknown,
  setupFields: readonly ChannelSetupField[],
): ChannelValidationResult {
  if (!isRecord(payload) || typeof payload.status !== "string" || !payload.status.trim()) {
    return { ok: false, message: "Unexpected validation response.", fieldErrors: {} }
  }
  const status = payload.status.trim()
  const canEnable = typeof payload.can_enable === "boolean"
    ? payload.can_enable
    : (status === "connected" || status === "configured")
  const ok = canEnable && (status === "connected" || status === "configured")

  const checks: ParsedValidationCheck[] = Array.isArray(payload.checks)
    ? payload.checks.flatMap((item): ParsedValidationCheck[] => {
        if (!isRecord(item) || typeof item.id !== "string" || typeof item.status !== "string") return []
        return [{
          id: item.id,
          status: item.status,
          message: typeof item.message === "string" ? item.message.trim() : "",
        }]
      })
    : []

  const fieldErrors: Record<string, string> = {}
  const missingFields = Array.isArray(payload.missing_fields)
    ? payload.missing_fields.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : []
  for (const missing of missingFields) {
    const matched = findSetupField(setupFields, missing)
    if (matched) fieldErrors[matched.key] = "Required."
  }
  for (const check of checks) {
    if (check.status !== "fail" || !check.id.startsWith("field:")) continue
    const target = check.id.slice("field:".length)
    const matched = findSetupField(setupFields, target)
    if (matched) fieldErrors[matched.key] = check.message || "Required."
  }

  const serverMessage = typeof payload.message === "string" ? payload.message.trim() : ""
  const identityName = isRecord(payload.identity) && typeof payload.identity.name === "string"
    ? payload.identity.name.trim()
    : ""

  let message: string
  if (ok) {
    if (status === "connected" && identityName) {
      message = serverMessage && serverMessage !== "Connection verified."
        ? `${serverMessage} (${identityName})`
        : `Connected as ${identityName}.`
    } else {
      message = serverMessage || (status === "connected" ? "Connection verified." : "Configuration looks valid.")
    }
  } else {
    const failedDetail = checks.find((check) => check.status === "fail" && !check.id.startsWith("field:") && check.message)
    const anyFailed = checks.find((check) => check.status === "fail" && check.message)
    message = failedDetail?.message || serverMessage || anyFailed?.message || "Validation failed."
  }

  return { ok, message, fieldErrors }
}

export function cycleModelApi(
  supportedApis: string[],
  current: ModelAPIConfig | null,
): ModelAPIConfig | null {
  const choices: Array<ModelAPIConfig | null> = [
    null,
    ...supportedApis.map((api) => ({ supported_apis: [...supportedApis], preferred_api: api })),
  ]
  const currentApi = current?.preferred_api ?? null
  const idx = choices.findIndex((choice) => (choice?.preferred_api ?? null) === currentApi)
  return choices[(idx + 1) % choices.length] ?? null
}

export function formatApiLabel(api: string | null): string {
  if (!api) return "Auto"
  if (api === "responses") return "Responses"
  if (api === "chat_completions") return "Chat Completions"
  if (api === "anthropic_messages") return "Messages"
  return api
}

function sameModelApi(a: ModelAPIConfig | null, b: ModelAPIConfig | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.preferred_api === b.preferred_api
    && a.supported_apis.length === b.supported_apis.length
    && a.supported_apis.every((api, idx) => api === b.supported_apis[idx])
}

export function isProviderDraftDirty(
  provider: SettingsProvider | null,
  draft: ProviderDraft,
): boolean {
  const baseline = provider ? providerDraftFromRow(provider) : emptyCustomProviderDraft()
  const keyChanged = provider
    ? draft.apiKeyEdited && (Boolean(draft.apiKey.trim()) || Boolean(provider.apiKeyHint))
    : draft.apiKey.trim() !== baseline.apiKey.trim()
  return keyChanged
    || draft.displayName !== baseline.displayName
    || draft.apiBase !== baseline.apiBase
    || draft.thinkingStyle !== baseline.thinkingStyle
    || draft.region !== baseline.region
    || draft.profile !== baseline.profile
    || draft.useProxy !== baseline.useProxy
    || !sameModelApi(draft.api, baseline.api)
    || draft.extraHeaders !== baseline.extraHeaders
    || draft.extraQuery !== baseline.extraQuery
    || draft.extraBody !== baseline.extraBody
}

export function isPresetDraftDirty(
  settings: SettingsPayloadSnapshot,
  draft: PresetDraft,
  initialProvider: string,
  defaultMakePrimary: boolean,
): boolean {
  let baseline: PresetDraft
  if (!draft.creating && draft.originalName) {
    const existing = settings.modelPresets.find((p) => !p.isDefault && p.name === draft.originalName)
    if (!existing) return true
    baseline = presetDraftFromExisting(settings, existing)
  } else {
    baseline = createNewPresetDraft(settings, initialProvider, { makePrimary: defaultMakePrimary })
  }
  return draft.name !== baseline.name
    || draft.provider !== baseline.provider
    || draft.model !== baseline.model
    || draft.maxTokens !== baseline.maxTokens
    || draft.contextWindowTokens !== baseline.contextWindowTokens
    || draft.temperature !== baseline.temperature
    || draft.supportsImages !== baseline.supportsImages
    || draft.reasoningEffort !== baseline.reasoningEffort
    || draft.codexFastMode !== baseline.codexFastMode
    || !sameModelApi(draft.api, baseline.api)
    || draft.extraHeaders !== baseline.extraHeaders
    || draft.extraQuery !== baseline.extraQuery
    || draft.extraBody !== baseline.extraBody
    || draft.makePrimary !== baseline.makePrimary
}

export function isChannelDraftDirty(
  channel: ChannelFeatureInfo,
  draft: ChannelDraft,
): boolean {
  if (draft.clearedSecrets.size > 0) return true
  const baseline = channelDraftFromFeature(channel)
  for (const field of channel.setupFields) {
    const val = draft.values[field.key] ?? ""
    if (field.kind === "secret") {
      if (draft.touched.has(field.key) && val.trim() !== "") return true
    } else if (val !== (baseline.values[field.key] ?? "")) {
      return true
    }
  }
  return false
}
