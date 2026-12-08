import { turnFailureLine } from "../platform/turn-failure"
import { isRecoveryState } from "../../../packages/client-events/notifications"

import type {
  ApiReauthenticator,
  ChannelFeatureInfo,
  ChannelSetupField,
  GatewayApiConnection,
  HistoryMessage,
  HistorySnapshot,
  InboundEvent,
  MentionCandidate,
  ModelAPIConfig,
  ProviderModelItem,
  ProviderModelsResult,
  RuntimeControls,
  SessionContextSnapshot,
  SessionSummary,
  SessionUsageSnapshot,
  SettingsModelPreset,
  SettingsPayloadSnapshot,
  SettingsProvider,
  SkillCandidate,
  SlashCommand,
  SlashCommandLifecycle,
  TokenUsage,
} from "./types"
import {
  decodeInboundEvent,
  isRecord,
  isTokenUsage,
  isWorkspaceScope,
  optional,
} from "./validation"

const SKILL_REFERENCE_NAME = /^[A-Za-z0-9_-]+$/u
const SESSION_HANDLE_NAME = /^[a-z]{4,16}$/u
const SLASH_COMMAND_LIFECYCLES = new Set([
  "side_channel",
  "finalize_active_turn",
  "stop_active_turn",
  "agent_turn",
  "agent_turn_with_args",
])

async function fetchApi(
  apiUrl: string,
  apiToken: string,
  path: string,
  reauthenticate?: ApiReauthenticator,
  signal?: AbortSignal,
): Promise<Response> {
  const request = (connection: GatewayApiConnection) => {
    signal?.throwIfAborted()
    return fetch(`${connection.apiUrl}${path}`, {
      headers: { Authorization: `Bearer ${connection.apiToken}` },
      ...(signal ? { signal } : {}),
    })
  }
  const response = await request({ apiUrl, apiToken })
  signal?.throwIfAborted()
  if (response.status !== 401 || !reauthenticate) return response
  return request(await reauthenticate(apiToken))
}

type HistoryEvent = Extract<InboundEvent, { event:
  | "user_message" | "message" | "file_edit" | "delta" | "stream_end"
  | "reasoning_delta" | "reasoning_end" | "context_compaction" | "turn_end"
}> & { round_usages?: TokenUsage[] }

interface ThreadPage {
  events: HistoryEvent[]
  page?: { has_more_before?: boolean; before_cursor?: string; user_message_offset?: number }
}

function parseHistoryEvents(values: unknown[]): HistoryEvent[] {
  const events: HistoryEvent[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const event = decodeInboundEvent(value)
    if (!event || !isRecord(value) || !optional(value.turn_id, "string")) {
      throw new Error("Invalid history event")
    }
    if (typeof value.projection_id === "string") {
      if (seen.has(value.projection_id)) continue
      seen.add(value.projection_id)
    }
    switch (event.event) {
      case "user_message":
      case "message":
      case "file_edit":
      case "delta":
      case "stream_end":
      case "reasoning_delta":
      case "reasoning_end":
      case "context_compaction":
        events.push(event)
        break
      case "turn_end":
        events.push({
          ...event,
          round_usages: Array.isArray(value.round_usages) ? value.round_usages.filter(isTokenUsage) : [],
        })
        break
      default:
        throw new Error(`Unsupported history event: ${event.event}`)
    }
  }
  return events
}

async function fetchThreadPage(
  apiUrl: string,
  apiToken: string,
  chatId: string,
  beforeCursor?: string | null,
  reauthenticate?: ApiReauthenticator,
  signal?: AbortSignal,
): Promise<ThreadPage> {
  if (!apiUrl || !apiToken) return { events: [] }
  const key = encodeURIComponent(`websocket:${chatId}`)
  const params = new URLSearchParams({ limit: "120", direction: "latest" })
  if (beforeCursor) params.set("before", beforeCursor)
  const response = await fetchApi(
    apiUrl,
    apiToken,
    `/api/sessions/${key}/webui-thread?${params}`,
    reauthenticate,
    signal,
  )
  if (response.status === 404) return { events: [] }
  if (!response.ok) throw new Error(`history request failed: HTTP ${response.status}`)
  const payload: unknown = await response.json()
  if (!isRecord(payload) || typeof payload.schemaVersion !== "number") {
    throw new Error("Invalid history response")
  }
  const page = isRecord(payload.page) ? payload.page : undefined
  const pagination = {
    has_more_before: page?.has_more_before === true,
    before_cursor: typeof page?.before_cursor === "string" ? page.before_cursor : undefined,
    user_message_offset: typeof page?.user_message_offset === "number" ? page.user_message_offset : undefined,
  }
  if (payload.projection === "events" && Array.isArray(payload.events)) {
    return { events: parseHistoryEvents(payload.events), page: pagination }
  }
  throw new Error("Unsupported history response format")
}

export async function fetchSessionUsage(
  apiUrl: string,
  apiToken: string,
  chatId: string,
  reauthenticate?: ApiReauthenticator,
  signal?: AbortSignal,
): Promise<SessionUsageSnapshot> {
  const payload = await fetchThreadPage(apiUrl, apiToken, chatId, undefined, reauthenticate, signal)
  signal?.throwIfAborted()
  const snapshot: SessionUsageSnapshot = { context: null, rounds: [] }
  const seenTurns = new Set<unknown>()
  let contextResolved = false
  for (const event of [...payload.events].reverse()) {
    if (event.event === "context_compaction" && event.phase === "succeeded") contextResolved = true
    if (event.event !== "turn_end") continue
    const usage = event.usage
    if (!contextResolved && typeof usage?.context_tokens === "number"
      && Number.isFinite(usage.context_tokens) && usage.context_tokens >= 0) {
      const window = event.context_window_tokens
      snapshot.context = {
        tokens: usage.context_tokens,
        ...(typeof window === "number" && Number.isFinite(window) && window > 0
          ? { windowTokens: window } : {}),
      }
      contextResolved = true
    }
    const turnKey = event.turn_id || event
    if (seenTurns.has(turnKey)) continue
    seenTurns.add(turnKey)
    for (const round of [...(event.round_usages ?? [])].reverse()) {
      if (snapshot.rounds.length >= 8) break
      if (typeof round.prompt_tokens === "number"
        && Number.isFinite(round.prompt_tokens) && round.prompt_tokens > 0) {
        snapshot.rounds.push(round)
      }
    }
  }
  snapshot.rounds.reverse()
  return snapshot
}

export async function fetchHistory(
  apiUrl: string,
  apiToken: string,
  chatId: string,
  beforeCursor?: string | null,
  reauthenticate?: ApiReauthenticator,
): Promise<HistorySnapshot> {
  const payload = await fetchThreadPage(apiUrl, apiToken, chatId, beforeCursor, reauthenticate)
  let userIndex = typeof payload.page?.user_message_offset === "number"
    ? Math.max(0, payload.page.user_message_offset)
    : 0
  const messages: HistoryMessage[] = []
  let stream: { row: HistoryMessage; turnId?: string } | null = null
  let lastAnswer: { row: HistoryMessage; turnId?: string } | null = null
  for (const event of payload.events) {
    switch (event.event) {
      case "user_message": {
        if (event.starts_turn) stream = null
        const media = event.media_urls ?? []
        if (!event.text.trim() && !media.length) break
        userIndex += 1
        messages.push({
          role: "user", content: event.text,
          ...(media.length ? { media } : {}),
          ...(event.turn_id ? { turnId: event.turn_id } : {}),
          ...(event.editSourceId ? { editSourceId: event.editSourceId } : {}),
        })
        lastAnswer = null
        break
      }
      case "delta":
      case "stream_end":
        if (!stream || stream.turnId !== event.turn_id) {
          const row: HistoryMessage = { role: "assistant", content: "", forkIndex: userIndex }
          messages.push(row)
          stream = { row, turnId: event.turn_id }
        }
        if (event.event === "delta") stream.row.content += event.text
        else if (event.text !== undefined) stream.row.content = event.text
        lastAnswer = stream
        if (event.event === "stream_end" && !(event.resuming && event.merge_next)) stream = null
        break
      case "message":
        if (event.kind === "reasoning") break
        if (event.kind === "tool_hint" || event.kind === "progress") {
          messages.push({
            role: "activity", content: event.text,
            ...(event.tool_events?.length ? { toolEvents: event.tool_events } : {}),
          })
        } else if (event.side_channel === true) {
          messages.push({ role: "assistant", content: event.text, forkIndex: userIndex,
            ...(event.render_as === "text" ? { renderAs: event.render_as } : {}) })
        } else {
          // A final message can repeat the answer already saved by stream_end.
          if (stream && stream.turnId === event.turn_id) {
            stream.row.content = event.text
            lastAnswer = stream
          } else if (!lastAnswer || lastAnswer.turnId !== event.turn_id || lastAnswer.row.content !== event.text) {
            const row: HistoryMessage = { role: "assistant", content: event.text, forkIndex: userIndex }
            messages.push(row)
            lastAnswer = { row, turnId: event.turn_id }
          }
          if (event.render_as === "text" && lastAnswer) lastAnswer.row.renderAs = event.render_as
          stream = null
        }
        break
      case "file_edit":
        if (event.edits.length) messages.push({ role: "activity", content: "", fileEdits: event.edits })
        break
      case "context_compaction":
        stream = null
        messages.push({
          role: "activity", content: "",
          compaction: { id: event.compaction_id, phase: event.phase },
        })
        break
      case "turn_end":
        if (event.outcome === "failed") {
          messages.push({ role: "error", content: turnFailureLine(event), turnId: event.turn_id })
        }
        stream = null
        lastAnswer = null
        break
      case "reasoning_delta":
      case "reasoning_end":
        break
    }
  }
  return {
    messages: messages.filter((row) => row.role !== "assistant"
      || (row.renderAs === "text" ? row.content : row.content.trim())),
    hasMoreBefore: payload.page?.has_more_before === true,
    beforeCursor: typeof payload.page?.before_cursor === "string"
      ? payload.page.before_cursor
      : null,
    userMessageOffset: typeof payload.page?.user_message_offset === "number"
      ? Math.max(0, payload.page.user_message_offset)
      : 0,
  }
}

export async function fetchSessionContext(
  apiUrl: string,
  apiToken: string,
  chatId: string,
  reauthenticate?: ApiReauthenticator,
): Promise<SessionContextSnapshot | null> {
  if (!apiUrl || !apiToken) return null
  const key = encodeURIComponent(`websocket:${chatId}`)
  const response = await fetchApi(
    apiUrl,
    apiToken,
    `/api/sessions/${key}/context`,
    reauthenticate,
  )
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`context request failed: HTTP ${response.status}`)
  const value = await response.json() as Record<string, unknown>
  const number = (key: string) => typeof value[key] === "number" ? value[key] as number : 0
  return {
    totalMessages: number("total_messages"),
    archivedMessages: number("archived_messages"),
    replayMessages: number("replay_messages"),
    estimatedReplayTokens: number("estimated_replay_tokens"),
    estimatedSummaryTokens: number("estimated_summary_tokens"),
    estimatedSessionTokens: number("estimated_session_tokens"),
    archivedSummary: typeof value.archived_summary === "string" ? value.archived_summary : null,
    archivedSummaryAt: typeof value.archived_summary_at === "string"
      ? value.archived_summary_at
      : null,
    lastUsage: isTokenUsage(value.last_usage) ? value.last_usage : null,
  }
}

export async function fetchSlashCommands(
  apiUrl: string,
  apiToken: string,
  reauthenticate?: ApiReauthenticator,
): Promise<SlashCommand[]> {
  if (!apiUrl || !apiToken) return []
  const response = await fetchApi(apiUrl, apiToken, "/api/commands", reauthenticate)
  if (!response.ok) throw new Error(`command request failed: HTTP ${response.status}`)
  const payload = await response.json() as { commands?: unknown[] }
  return (payload.commands || []).flatMap((value) => {
    if (
      !isRecord(value)
      || typeof value.command !== "string"
      || typeof value.lifecycle !== "string"
      || !SLASH_COMMAND_LIFECYCLES.has(value.lifecycle)
    ) return []
    return [{
      command: value.command,
      title: typeof value.title === "string" ? value.title : value.command,
      description: typeof value.description === "string" ? value.description : "",
      argHint: typeof value.arg_hint === "string" ? value.arg_hint : "",
      lifecycle: value.lifecycle as SlashCommandLifecycle,
      acceptsArgs: value.accepts_args === true,
    }]
  })
}

export async function fetchAvailableSkills(
  apiUrl: string,
  apiToken: string,
  reauthenticate?: ApiReauthenticator,
): Promise<SkillCandidate[]> {
  if (!apiUrl || !apiToken) return []
  const response = await fetchApi(apiUrl, apiToken, "/api/webui/skills", reauthenticate)
  if (!response.ok) throw new Error(`skill request failed: HTTP ${response.status}`)
  const payload = await response.json() as { skills?: unknown[] }
  return (payload.skills || []).flatMap((value) => {
    if (
      !isRecord(value)
      || typeof value.name !== "string"
      || !SKILL_REFERENCE_NAME.test(value.name)
      || value.enabled !== true
      || value.available !== true
    ) return []
    return [{
      name: value.name,
      description: typeof value.description === "string" ? value.description : value.name,
      source: typeof value.source === "string" ? value.source : "unknown",
    }]
  })
}

export async function fetchRuntimeControls(
  apiUrl: string,
  apiToken: string,
  reauthenticate?: ApiReauthenticator,
): Promise<RuntimeControls> {
  if (!apiUrl || !apiToken) return { modelPresets: [], canUseFullAccess: false }
  const [settingsResponse, workspacesResponse] = await Promise.all([
    fetchApi(apiUrl, apiToken, "/api/settings", reauthenticate),
    fetchApi(apiUrl, apiToken, "/api/workspaces", reauthenticate).catch(() => null),
  ])
  if (!settingsResponse.ok) {
    throw new Error(`settings request failed: HTTP ${settingsResponse.status}`)
  }
  const settings = await settingsResponse.json() as { model_presets?: unknown[] }
  const workspaces = workspacesResponse?.ok
    ? await workspacesResponse.json() as { controls?: unknown }
    : {}
  const modelPresets = (settings.model_presets || []).flatMap((value) => {
    if (!isRecord(value) || typeof value.name !== "string" || typeof value.model !== "string") {
      return []
    }
    const name = value.name.trim()
    return name ? [{ name, model: value.model.trim() }] : []
  })
  const controls = isRecord(workspaces.controls) ? workspaces.controls : {}
  return {
    modelPresets,
    canUseFullAccess: controls.can_use_full_access === true,
  }
}

export async function fetchSessions(
  apiUrl: string,
  apiToken: string,
  reauthenticate?: ApiReauthenticator,
): Promise<SessionSummary[]> {
  if (!apiUrl || !apiToken) return []
  const [response, sidebarResponse] = await Promise.all([
    fetchApi(apiUrl, apiToken, "/api/sessions", reauthenticate),
    fetchApi(apiUrl, apiToken, "/api/webui/sidebar-state", reauthenticate).catch(() => null),
  ])
  if (!response.ok) throw new Error(`session request failed: HTTP ${response.status}`)
  const payload = await response.json() as { sessions?: unknown[] }
  let sidebar: Record<string, unknown> = {}
  if (sidebarResponse?.ok) {
    try {
      const value: unknown = await sidebarResponse.json()
      if (isRecord(value)) sidebar = value
    } catch {
      // Session navigation remains available against older or damaged sidebar state.
    }
  }
  const pinned = new Set(Array.isArray(sidebar.pinned_keys) ? sidebar.pinned_keys : [])
  const titles = isRecord(sidebar.title_overrides) ? sidebar.title_overrides : {}
  return (payload.sessions || []).flatMap((value) => {
    if (!isRecord(value) || typeof value.key !== "string" || !value.key.startsWith("websocket:")) {
      return []
    }
    const chatId = value.key.slice("websocket:".length)
    if (!chatId) return []
    const titleOverride = titles[value.key]
    const handle = value.handle
    return [{
      key: value.key,
      chatId,
      ...(isRecord(handle) && typeof handle.id === "string" && handle.id
        && typeof handle.name === "string" && SESSION_HANDLE_NAME.test(handle.name)
        ? { handle: { id: handle.id, name: handle.name } } : {}),
      title: typeof titleOverride === "string"
        ? titleOverride
        : typeof value.title === "string" ? value.title : "",
      preview: typeof value.preview === "string" ? value.preview : "",
      createdAt: typeof value.created_at === "string" ? value.created_at : null,
      updatedAt: typeof value.updated_at === "string" ? value.updated_at : null,
      runStartedAt: typeof value.run_started_at === "number" ? value.run_started_at : null,
      modelPreset: typeof value.model_preset === "string" && value.model_preset.trim()
        ? value.model_preset.trim()
        : null,
      ...(isRecoveryState(value.recovery_state)
        ? { recoveryState: value.recovery_state }
        : {}),
      ...(isWorkspaceScope(value.workspace_scope) ? { workspaceScope: value.workspace_scope } : {}),
      pinned: pinned.has(value.key),
      archived: value.archived === true,
    }]
  })
}

/** Installed capabilities and saved chats share one mention namespace. */
export async function fetchMentionCandidates(
  apiUrl: string,
  apiToken: string,
  reauthenticate?: ApiReauthenticator,
): Promise<MentionCandidate[]> {
  if (!apiUrl || !apiToken) return []
  const [sessions, appsResponse, mcpResponse] = await Promise.all([
    fetchSessions(apiUrl, apiToken, reauthenticate),
    fetchApi(
      apiUrl,
      apiToken,
      "/api/settings/cli-apps?installed_only=1",
      reauthenticate,
    ).catch(() => null),
    fetchApi(apiUrl, apiToken, "/api/settings/mcp-presets", reauthenticate).catch(() => null),
  ])
  const sessionCandidates = sessions.flatMap<MentionCandidate>((session) => session.handle ? [{
    kind: "session",
    name: session.handle.name,
    displayName: sessionLabelForMention(session),
    description: session.preview || "Saved session",
    session: {
      ...session.handle,
      session_key: session.key,
      title: session.title || undefined,
    },
  }] : [])
  const used = new Set(sessionCandidates.map((candidate) => candidate.name.toLocaleLowerCase()))
  const uniqueName = (raw: string) => {
    const base = raw || "session"
    let name = base
    let suffix = 2
    while (used.has(name.toLocaleLowerCase())) name = `${base}-${suffix++}`
    used.add(name.toLocaleLowerCase())
    return name
  }
  const candidates: MentionCandidate[] = []
  if (appsResponse?.ok) {
    const payload = await appsResponse.json() as { apps?: unknown[] }
    for (const value of payload.apps || []) {
      if (!isRecord(value) || value.installed !== true || typeof value.name !== "string") continue
      const name = uniqueName(value.name)
      candidates.push({
        kind: "cli",
        name,
        ...(name === value.name ? {} : { targetName: value.name }),
        displayName: typeof value.display_name === "string" ? value.display_name : name,
        description: typeof value.description === "string" ? value.description : "CLI app",
      })
    }
  }
  if (mcpResponse?.ok) {
    const payload = await mcpResponse.json() as { presets?: unknown[] }
    for (const value of payload.presets || []) {
      if (
        !isRecord(value)
        || value.installed !== true
        || value.configured !== true
        || typeof value.name !== "string"
      ) continue
      const name = uniqueName(value.name)
      candidates.push({
        kind: "mcp",
        name,
        ...(name === value.name ? {} : { targetName: value.name }),
        displayName: typeof value.display_name === "string" ? value.display_name : name,
        description: typeof value.description === "string" ? value.description : "MCP server",
      })
    }
  }
  return [...candidates, ...sessionCandidates]
}

function sessionLabelForMention(session: SessionSummary): string {
  return (session.title || session.preview || "Untitled chat").replace(/\s+/gu, " ").trim()
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

function asRecordOrNull(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

function decodeModelApiConfig(value: unknown): ModelAPIConfig | null {
  if (!isRecord(value) || typeof value.preferred_api !== "string" || !Array.isArray(value.supported_apis)) {
    return null
  }
  const supported = asStringArray(value.supported_apis)
  if (!supported.length) return null
  return { supported_apis: supported, preferred_api: value.preferred_api }
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json() as unknown
    if (isRecord(body) && typeof body.error === "string" && body.error.trim()) {
      return `HTTP ${response.status}: ${body.error.trim()}`
    }
  } catch {
    // Keep HTTP status fallback when response body is not JSON.
  }
  return `${fallback}: HTTP ${response.status}`
}

export function decodeSettingsPayload(payload: unknown): SettingsPayloadSnapshot {
  if (!isRecord(payload)) throw new Error("Invalid settings payload")
  const agent = isRecord(payload.agent) ? payload.agent : {}
  const providers: SettingsProvider[] = Array.isArray(payload.providers)
    ? payload.providers.flatMap((raw): SettingsProvider[] => {
        if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name) return []
        const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : raw.name
        const catalog = asString(raw.model_catalog, "unsupported")
        const authType = raw.auth_type === "oauth" ? "oauth" : "api_key"
        const isCustom = raw.is_custom === true
        const isLocal = catalog === "local"
        const apiKeyRequired = raw.api_key_required !== false
        const defaultApiBase = asNullableString(raw.default_api_base)
        const apiBaseRequired = isCustom
          || raw.name === "azure_openai"
          || (!apiKeyRequired && authType !== "oauth" && !isLocal && !defaultApiBase)
        return [{
          name: raw.name,
          label,
          isCustom,
          configured: raw.configured === true,
          authType,
          isLocal,
          apiKeyRequired,
          apiBaseRequired,
          apiKeyHint: asNullableString(raw.api_key_hint),
          apiBase: asNullableString(raw.api_base),
          defaultApiBase,
          modelSelectable: raw.model_selectable !== false,
          modelCatalog: catalog,
          requestApis: asStringArray(raw.request_apis),
          adapterRequestApis: asStringArray(raw.adapter_request_apis),
          api: decodeModelApiConfig(raw.api),
          providerApiConfigurable: raw.provider_api_configurable === true,
          modelApiConfigurable: raw.model_api_configurable === true,
          codexFastModeSupported: raw.codex_fast_mode_supported === true,
          codexUltrafastModels: asStringArray(raw.codex_ultrafast_models),
          advancedFields: asStringArray(raw.advanced_fields),
          extraHeaders: asRecordOrNull(raw.extra_headers),
          extraBody: asRecordOrNull(raw.extra_body),
          extraQuery: asRecordOrNull(raw.extra_query),
          thinkingStyle: asNullableString(raw.thinking_style),
          region: asNullableString(raw.region),
          profile: asNullableString(raw.profile),
          useProxy: raw.use_proxy === true,
          oauthAccount: asNullableString(raw.oauth_account),
          oauthExpiresAt: asNullableNumber(raw.oauth_expires_at),
          oauthLoginSupported: raw.oauth_login_supported === true,
        }]
      })
    : []

  const modelPresets: SettingsModelPreset[] = Array.isArray(payload.model_presets)
    ? payload.model_presets.flatMap((raw): SettingsModelPreset[] => {
        if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name) return []
        const modelOptions = isRecord(raw.model_options) ? raw.model_options : {}
        const codexOpt = isRecord(modelOptions.codex_fast_mode) ? modelOptions.codex_fast_mode : null
        const rawFast = raw.codex_fast_mode
        const codexFastMode = rawFast === "ultrafast" || typeof rawFast === "boolean" ? rawFast : null
        return [{
          name: raw.name,
          model: asString(raw.model),
          provider: asString(raw.provider, "auto"),
          resolvedProvider: asString(raw.resolved_provider, asString(raw.provider, "auto")),
          active: raw.active === true,
          isDefault: raw.is_default === true,
          maxTokens: asNumber(raw.max_tokens, 8192),
          contextWindowTokens: asNumber(raw.context_window_tokens, 200_000),
          temperature: asNumber(raw.temperature, 0.1),
          supportsImages: raw.supports_images !== false,
          reasoningEffort: asNullableString(raw.reasoning_effort),
          reasoningEffortValues: asStringArray(raw.reasoning_effort_values),
          codexFastMode,
          codexUltrafastSupported: codexOpt?.ultrafast_supported === true,
          api: decodeModelApiConfig(raw.api),
          extraHeaders: asRecordOrNull(raw.extra_headers),
          extraBody: asRecordOrNull(raw.extra_body),
          extraQuery: asRecordOrNull(raw.extra_query),
        }]
      })
    : []

  const webSearch = isRecord(payload.web_search) ? payload.web_search : {}
  const web = isRecord(payload.web) ? payload.web : {}
  const webFetch = isRecord(web.fetch) ? web.fetch : {}
  const imageGen = isRecord(payload.image_generation) ? payload.image_generation : {}
  const transcription = isRecord(payload.transcription) ? payload.transcription : {}
  const runtime = isRecord(payload.runtime) ? payload.runtime : {}
  const advanced = isRecord(payload.advanced) ? payload.advanced : {}

  return {
    agent: {
      model: asString(agent.model),
      provider: asString(agent.provider, "auto"),
      resolvedProvider: asString(agent.resolved_provider, asString(agent.provider, "auto")),
      modelPreset: asString(agent.model_preset, "default"),
      maxTokens: asNumber(agent.max_tokens, 8192),
      contextWindowTokens: asNumber(agent.context_window_tokens, 200_000),
      temperature: asNumber(agent.temperature, 0.1),
      supportsImages: agent.supports_images !== false,
      reasoningEffort: asNullableString(agent.reasoning_effort),
      timezone: asString(agent.timezone, "UTC"),
      toolHintMaxLength: asNumber(agent.tool_hint_max_length, 40),
    },
    providers,
    modelPresets,
    modelCallOrder: asStringArray(payload.model_call_order),
    modelCallOrderEditable: payload.model_call_order_editable === true,
    modelConfigurationMigratable: payload.model_configuration_migratable === true,
    modelApiResolutionSupported: payload.model_api_resolution_supported === true,
    providerApiConfigurationSupported: payload.provider_api_configuration_supported === true,
    modelRequestOverridesSupported: payload.model_request_overrides_supported === true,
    requiresRestart: payload.requires_restart === true,
    restartRequiredSections: asStringArray(payload.restart_required_sections),
    restartRequiredReasons: asStringArray(payload.restart_required_reasons),
    webSearch: {
      provider: asString(webSearch.provider, "duckduckgo"),
      apiKeyHint: asNullableString(webSearch.api_key_hint),
      baseUrl: asNullableString(webSearch.base_url),
      maxResults: asNumber(webSearch.max_results, 5),
      timeout: asNumber(webSearch.timeout, 15),
      providers: Array.isArray(webSearch.providers)
        ? webSearch.providers.flatMap((item) => {
            if (!isRecord(item) || typeof item.name !== "string") return []
            const rawCred = typeof item.credential === "string" ? item.credential : ""
            const credential = rawCred === "api_key" || rawCred === "optional_api_key" || rawCred === "base_url" || rawCred === "none"
              ? rawCred
              : (item.requires_api_key === true ? "api_key" : "none")
            return [{
              name: item.name,
              label: asString(item.label, item.name),
              credential,
              requiresApiKey: credential === "api_key" || credential === "optional_api_key",
            }]
          })
        : [],
    },
    web: {
      enable: web.enable !== false,
      useProxy: web.use_proxy === true,
      userAgent: asNullableString(web.user_agent),
      useJinaReader: webFetch.use_jina_reader === true,
    },
    imageGeneration: {
      enabled: imageGen.enabled === true,
      provider: asString(imageGen.provider),
      providerConfigured: imageGen.provider_configured === true,
      model: asString(imageGen.model),
      defaultAspectRatio: asString(imageGen.default_aspect_ratio, "1:1"),
      defaultImageSize: asString(imageGen.default_image_size, "1K"),
      maxImagesPerTurn: asNumber(imageGen.max_images_per_turn, 1),
      saveDir: asString(imageGen.save_dir, "generated_images"),
      providers: Array.isArray(imageGen.providers)
        ? imageGen.providers.flatMap((item) => {
            if (!isRecord(item) || typeof item.name !== "string") return []
            return [{
              name: item.name,
              label: asString(item.label, item.name),
              configured: item.configured === true,
              models: asStringArray(item.models),
              defaultModel: asNullableString(item.default_model),
            }]
          })
        : [],
    },
    transcription: {
      enabled: transcription.enabled === true,
      provider: asString(transcription.provider),
      providerConfigured: transcription.provider_configured === true,
      model: asString(transcription.model),
      language: asString(transcription.language),
      providers: Array.isArray(transcription.providers)
        ? transcription.providers.flatMap((item) => {
            if (!isRecord(item) || typeof item.name !== "string") return []
            return [{
              name: item.name,
              label: asString(item.label, item.name),
              configured: item.configured === true,
            }]
          })
        : [],
    },
    runtimeConfig: isRecord(payload.runtime_config) ? payload.runtime_config : {},
    runtime: {
      configPath: asString(runtime.config_path),
      workspacePath: asString(runtime.workspace_path),
      gatewayHost: asString(runtime.gateway_host, "127.0.0.1"),
      gatewayPort: asNumber(runtime.gateway_port, 18790),
    },
    advanced: {
      restrictToWorkspace: advanced.restrict_to_workspace === true,
      webuiDefaultAccessMode: advanced.webui_default_access_mode === "full" ? "full" : "restricted",
      webuiAllowLocalServiceAccess: advanced.webui_allow_local_service_access === true,
      mcpServerCount: asNumber(advanced.mcp_server_count, 0),
      execEnabled: advanced.exec_enabled !== false,
      execSandbox: asNullableString(advanced.exec_sandbox),
    },
    raw: payload,
  }
}

export function decodeProviderModelsPayload(payload: unknown): ProviderModelsResult {
  if (!isRecord(payload)) throw new Error("Invalid provider models payload")
  const models: ProviderModelItem[] = Array.isArray(payload.models)
    ? payload.models.flatMap((raw): ProviderModelItem[] => {
        if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim()) return []
        return [{
          id: raw.id.trim(),
          label: asNullableString(raw.label),
          description: asNullableString(raw.description),
          ownedBy: asNullableString(raw.owned_by),
          contextWindow: asNullableNumber(raw.context_window),
          maxOutputTokens: asNullableNumber(raw.max_output_tokens),
          inputModalities: Array.isArray(raw.input_modalities) ? asStringArray(raw.input_modalities) : null,
          reasoningEfforts: asStringArray(raw.reasoning_efforts),
          defaultReasoningEffort: asNullableString(raw.default_reasoning_effort),
          api: decodeModelApiConfig(raw.api),
        }]
      })
    : []
  return {
    provider: asString(payload.provider),
    status: asString(payload.status, "error"),
    catalogKind: asString(payload.catalog_kind, "unsupported"),
    source: asNullableString(payload.source),
    errorKind: asNullableString(payload.error_kind),
    models,
    modelCount: asNumber(payload.model_count, models.length),
    message: asNullableString(payload.message),
  }
}

export function decodeChannelFeaturesPayload(payload: unknown): ChannelFeatureInfo[] {
  if (!isRecord(payload) || !Array.isArray(payload.features)) return []
  return payload.features.flatMap((raw): ChannelFeatureInfo[] => {
    if (!isRecord(raw) || raw.type !== "channel" || typeof raw.name !== "string") return []
    const capabilities = asStringArray(raw.capabilities)
    const setup = isRecord(raw.setup) ? raw.setup : null
    const setupFields: ChannelSetupField[] = Array.isArray(setup?.fields)
      ? setup.fields.flatMap((field): ChannelSetupField[] => {
          if (!isRecord(field) || typeof field.key !== "string" || typeof field.field !== "string") return []
          return [{
            key: field.key,
            field: field.field,
            kind: asString(field.kind, "string"),
            choices: asStringArray(field.choices),
            required: field.required === true,
            defaultValue: asNullableString(field.default_value),
          }]
        })
      : []
    const configValues: Record<string, string> = {}
    if (isRecord(raw.config_values)) {
      for (const [k, v] of Object.entries(raw.config_values)) {
        if (typeof v === "string") configValues[k] = v
      }
    }
    return [{
      name: raw.name,
      displayName: asString(raw.display_name, raw.name),
      enabled: raw.enabled === true,
      running: raw.running === true,
      runtimeStatus: asNullableString(raw.runtime_status),
      runtimeError: asNullableString(raw.runtime_error),
      configured: raw.configured === true,
      installed: raw.installed !== false,
      installSupported: raw.install_supported === true,
      requiresRestart: raw.requires_restart === true,
      restartPending: raw.restart_pending === true,
      settingsVisible: raw.settings_visible !== false,
      alwaysEnabled: capabilities.includes("always_enabled"),
      dependencies: asStringArray(raw.dependencies),
      configValues,
      configuredFields: asStringArray(raw.configured_fields),
      setupFields,
      verifiesConnection: setup?.verifies_connection === true,
      officialUrl: asNullableString(setup?.official_url),
    }]
  })
}

export async function fetchSetupData(
  apiUrl: string,
  apiToken: string,
  path: string,
  reauthenticate?: ApiReauthenticator,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!apiUrl || !apiToken) throw new Error("gateway API is not ready")
  const response = await fetchApi(apiUrl, apiToken, path, reauthenticate, signal)
  if (!response.ok) throw new Error(await readErrorMessage(response, `request failed for ${path}`))
  return response.json() as Promise<unknown>
}

export async function fetchSettingsSnapshot(
  apiUrl: string,
  apiToken: string,
  reauthenticate?: ApiReauthenticator,
  signal?: AbortSignal,
): Promise<SettingsPayloadSnapshot> {
  const payload = await fetchSetupData(apiUrl, apiToken, "/api/settings", reauthenticate, signal)
  return decodeSettingsPayload(payload)
}

export async function fetchProviderModels(
  apiUrl: string,
  apiToken: string,
  provider: string,
  refresh = false,
  reauthenticate?: ApiReauthenticator,
  signal?: AbortSignal,
): Promise<ProviderModelsResult> {
  const params = new URLSearchParams({ provider })
  if (refresh) params.set("refresh", "1")
  const payload = await fetchSetupData(
    apiUrl,
    apiToken,
    `/api/settings/provider-models?${params}`,
    reauthenticate,
    signal,
  )
  return decodeProviderModelsPayload(payload)
}

export async function fetchChannelFeatures(
  apiUrl: string,
  apiToken: string,
  reauthenticate?: ApiReauthenticator,
  signal?: AbortSignal,
): Promise<ChannelFeatureInfo[]> {
  const payload = await fetchSetupData(
    apiUrl,
    apiToken,
    "/api/settings/nanobot-features",
    reauthenticate,
    signal,
  )
  return decodeChannelFeaturesPayload(payload)
}

export async function fetchModelApiResolution(
  apiUrl: string,
  apiToken: string,
  provider: string,
  model: string,
  reasoningEffort?: string,
  reauthenticate?: ApiReauthenticator,
  signal?: AbortSignal,
): Promise<{ provider: string; api: string } | null> {
  const params = new URLSearchParams({ provider, model })
  if (reasoningEffort) params.set("reasoning_effort", reasoningEffort)
  const payload = await fetchSetupData(
    apiUrl,
    apiToken,
    `/api/settings/model-api?${params}`,
    reauthenticate,
    signal,
  )
  if (!isRecord(payload) || typeof payload.api !== "string") return null
  return { provider: asString(payload.provider, provider), api: payload.api }
}
