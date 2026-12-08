import type { ChannelFeatureInfo, SettingsPayloadSnapshot } from "../../../client"
import { truncateCell } from "../grid"
import {
  RUNTIME_FIELDS,
  RUNTIME_GROUPS,
  formatRuntimeFieldValue,
  isRuntimeFieldVisible,
  runtimeFieldSearchText,
  type RuntimeFieldSpec,
} from "../runtime-fields"
import type { ConfigRow, RowTone } from "../types"
import type { ConfigPageController } from "./context"

function channelStatusSummary(channel: ChannelFeatureInfo): { text: string; tone: RowTone } {
  if (!channel.installed) return { text: "Needs install", tone: "warning" }
  if (channel.runtimeError) return { text: "Error", tone: "error" }
  if (channel.enabled && channel.running) return { text: "Running", tone: "success" }
  if (channel.enabled && channel.restartPending) return { text: "Enabled (restart)", tone: "warning" }
  if (channel.enabled) return { text: "Enabled", tone: "success" }
  if (channel.configured) return { text: "Configured (off)", tone: "muted" }
  return { text: "Off", tone: "muted" }
}

export function buildChannelsRows(ctx: ConfigPageController): ConfigRow[] {
  const rows: ConfigRow[] = [{
    kind: "action",
    id: "channels-back",
    label: "← Configuration",
    description: "Return to Configuration overview.",
    run: () => ctx.navigate("home"),
  }]
  if (!ctx.channelsLoaded && ctx.busyLabel) {
    rows.push({
      kind: "action",
      id: "channels-loading",
      label: "Loading channels…",
      tone: "muted",
      description: "Fetching channel packages and live runtime status.",
      run: () => {},
    })
    return rows
  }
  const sorted = [...ctx.channels].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
    if (a.configured !== b.configured) return a.configured ? -1 : 1
    return a.displayName.localeCompare(b.displayName)
  })
  for (const channel of sorted) {
    const status = channelStatusSummary(channel)
    rows.push({
      kind: "action",
      id: `channel:${channel.name}`,
      label: channel.displayName,
      value: status.text,
      tone: status.tone,
      description: channel.runtimeError
        ? `Runtime error: ${channel.runtimeError}`
        : `Configure, validate, and enable or disable ${channel.displayName}.`,
      run: () => ctx.openChannelDetail(channel),
    })
  }
  rows.push({
    kind: "action",
    id: "channels-reload",
    label: "Reload channel status",
    tone: "muted",
    description: "Refresh channel installation and runtime status.",
    run: () => void ctx.loadChannels(true),
  })
  return rows
}

export function buildChannelDetailRows(ctx: ConfigPageController): ConfigRow[] {
  const channel = ctx.channels.find((c) => c.name === ctx.activeChannelName)
  const draft = ctx.channelDraft
  if (!channel || !draft) return []

  const status = channelStatusSummary(channel)
  const rows: ConfigRow[] = [{
    kind: "action",
    id: "ch-status",
    label: "Status",
    value: channel.runtimeError ? `${status.text}   ${truncateCell(channel.runtimeError, 32)}` : status.text,
    tone: status.tone,
    description: channel.officialUrl ? `Docs: ${channel.officialUrl}` : `${channel.displayName} runtime status.`,
    run: () => { if (channel.officialUrl) void ctx.launchBrowser(channel.officialUrl) },
  }]

  if (!channel.installed) {
    if (channel.dependencies.length > 0) {
      rows.push({
        kind: "action",
        id: "ch-deps",
        label: "Required packages",
        value: channel.dependencies.join(", "),
        tone: "muted",
        description: "Optional Python packages needed before enabling this channel.",
        run: () => {},
      })
    }
    if (channel.installSupported) {
      rows.push({
        kind: "action",
        id: "ch-install",
        label: `Install ${channel.displayName} dependencies`,
        value: "Install only",
        tone: "accent",
        description: "Install required channel dependencies through the gateway.",
        run: () => void ctx.runChannelFeatureAction("enable", channel.name, true),
      })
    }
    rows.push({
      kind: "action",
      id: "ch-back",
      label: "← Channels",
      description: "Return to Channels list.",
      run: () => ctx.handleEscape(),
    })
    return rows
  }

  const configuredSet = new Set(channel.configuredFields)
  const primary = channel.setupFields.filter((f) => f.required)
  const optional = channel.setupFields.filter((f) => !f.required)
  const visibleFields = draft.showAdvanced ? [...primary, ...optional] : (primary.length > 0 ? primary : optional)

  for (const field of visibleFields) {
    const value = draft.values[field.key] ?? ""
    const isSecret = field.kind === "secret"
    const fieldError = draft.fieldErrors[field.key]
    const shown = isSecret
      ? (draft.clearedSecrets.has(field.key)
          ? "(will clear)"
          : draft.touched.has(field.key) && value
            ? "•••••••• (draft)"
            : configuredSet.has(field.key) ? "•••••••• (saved)" : "(not set)")
      : (value || (field.required ? "(required)" : "(not set)"))

    const editField = () => {
      if (field.kind === "bool") {
        draft.values[field.key] = value.toLowerCase() === "true" ? "false" : "true"
        draft.touched.add(field.key)
        delete draft.fieldErrors[field.key]
        ctx.rebuildAndRender()
        return
      }
      if (field.kind === "enum" && field.choices.length > 0) {
        const idx = Math.max(0, field.choices.indexOf(value))
        draft.values[field.key] = field.choices[(idx + 1) % field.choices.length] ?? ""
        draft.touched.add(field.key)
        delete draft.fieldErrors[field.key]
        ctx.rebuildAndRender()
        return
      }
      ctx.openTextInput({
        label: `${channel.displayName}   ${field.key}`,
        hint: isSecret ? "Masked input   Enter apply   Esc cancel" : "Enter apply   Esc cancel",
        secret: isSecret,
        multiline: false,
        initialValue: isSecret ? "" : value,
        onSubmit: (nextVal) => {
          draft.values[field.key] = nextVal.trim()
          draft.touched.add(field.key)
          draft.clearedSecrets.delete(field.key)
          delete draft.fieldErrors[field.key]
          return null
        },
      })
    }

    rows.push({
      kind: "action",
      id: `ch-field:${field.key}`,
      label: field.key,
      value: fieldError ? `${shown}   (${fieldError})` : shown,
      tone: fieldError ? "error" : (field.required && !value && !configuredSet.has(field.key) ? "warning" : "default"),
      description: fieldError || `${field.kind} field (${field.field}).${isSecret ? " Delete clears saved secret." : ""}`,
      run: editField,
      onLeftRight: field.kind === "bool" || field.kind === "enum" ? editField : undefined,
      onDelete: isSecret
        ? () => {
            draft.values[field.key] = ""
            draft.clearedSecrets.add(field.key)
            draft.touched.add(field.key)
            ctx.rebuildAndRender()
          }
        : undefined,
    })
  }

  if (primary.length > 0 && optional.length > 0) {
    rows.push({
      kind: "action",
      id: "ch-adv-toggle",
      label: draft.showAdvanced ? "▾ Optional fields" : `▸ Optional fields (${optional.length})`,
      tone: "muted",
      description: "Show or hide optional channel configuration fields.",
      run: () => { draft.showAdvanced = !draft.showAdvanced; ctx.rebuildAndRender() },
    })
  }

  rows.push({ kind: "divider", label: "Validate & apply" })
  if (channel.setupFields.length > 0) {
    rows.push({
      kind: "action",
      id: "ch-validate",
      label: "Validate credentials",
      value: ctx.channelValidation ? ctx.channelValidation.message : (channel.verifiesConnection ? "Checks live connection" : "Checks required fields"),
      tone: ctx.channelValidation ? (ctx.channelValidation.ok ? "success" : "error") : "default",
      description: "Validate your channel configuration through the gateway before saving.",
      run: () => void ctx.validateChannel(channel, draft),
    })
    rows.push({
      kind: "action",
      id: "ch-save-enable",
      label: channel.enabled ? "Save changes" : "Save & enable channel",
      value: "Ctrl+S",
      tone: "accent",
      description: "Save channel credentials and enable the channel live.",
      run: () => void ctx.saveChannel(true),
    })
  }
  if (!channel.alwaysEnabled) {
    rows.push({
      kind: "action",
      id: "ch-toggle-enable",
      label: channel.enabled ? `Disable ${channel.displayName}` : `Enable ${channel.displayName}`,
      tone: channel.enabled ? "warning" : "success",
      description: channel.enabled ? "Stop and disable this channel." : "Enable this channel using its saved configuration.",
      run: () => void ctx.runChannelFeatureAction(channel.enabled ? "disable" : "enable", channel.name, false),
    })
  }
  rows.push({
    kind: "action",
    id: "ch-back",
    label: "← Channels",
    description: "Return to Channels list.",
    run: () => ctx.handleEscape(),
  })
  return rows
}

export function buildCapabilitiesRows(ctx: ConfigPageController): ConfigRow[] {
  const settings = ctx.settings
  if (!settings) return []
  const rows: ConfigRow[] = [{
    kind: "action",
    id: "cap-back",
    label: "← Configuration",
    description: "Return to Configuration overview.",
    run: () => ctx.navigate("home"),
  }]

  // Web Search & Fetch
  rows.push({ kind: "divider", label: "Web search & browsing" })
  const toggleWeb = () => void ctx.saveRuntimeFields({ "tools.web.enable": !settings.web.enable }, "Web tools updated.")
  rows.push({
    kind: "action",
    id: "cap-web-enable",
    label: "Web search & fetch",
    value: settings.web.enable ? "On" : "Off",
    tone: settings.web.enable ? "success" : "muted",
    description: "Allow the agent to search the web and fetch URLs.",
    run: toggleWeb,
    onLeftRight: toggleWeb,
  })
  const searchProviders = settings.webSearch.providers
  const switchSearchProvider = (next: SettingsPayloadSnapshot["webSearch"]["providers"][number]) => {
    if (next.credential === "api_key") {
      ctx.openTextInput({
        label: `${next.label} API key`,
        hint: "Masked input   Enter save & switch   Esc cancel",
        secret: true,
        multiline: false,
        initialValue: "",
        onSubmit: async (val) => {
          const trimmed = val.trim()
          if (!trimmed) return `Enter an API key for ${next.label}.`
          await ctx.mutateSettings(
            "settings.web_search.update",
            { provider: next.name, api_key: trimmed },
            `Web search provider: ${next.label}`,
          )
          return null
        },
      })
      return
    }
    if (next.credential === "base_url") {
      ctx.openTextInput({
        label: `${next.label} base URL`,
        hint: "e.g. http://localhost:8080   Enter save & switch   Esc cancel",
        secret: false,
        multiline: false,
        initialValue: settings.webSearch.baseUrl ?? "",
        onSubmit: async (val) => {
          const trimmed = val.trim()
          if (!trimmed) return `Enter a base URL for ${next.label}.`
          await ctx.mutateSettings(
            "settings.web_search.update",
            { provider: next.name, base_url: trimmed },
            `Web search provider: ${next.label}`,
          )
          return null
        },
      })
      return
    }
    void ctx.mutateSettings("settings.web_search.update", { provider: next.name }, `Web search provider: ${next.label}`)
  }
  const cycleSearchProvider = (dir: -1 | 1 = 1) => {
    if (searchProviders.length === 0) return
    const idx = Math.max(0, searchProviders.findIndex((p) => p.name === settings.webSearch.provider))
    switchSearchProvider(searchProviders[(idx + dir + searchProviders.length) % searchProviders.length]!)
  }
  const activeSearch = searchProviders.find((p) => p.name === settings.webSearch.provider)
  rows.push({
    kind: "action",
    id: "cap-search-provider",
    label: "Search provider",
    value: activeSearch?.label ?? settings.webSearch.provider,
    description: "Press Enter or ←/→ to switch search providers (prompts for key/URL when required).",
    run: () => cycleSearchProvider(1),
    onLeftRight: cycleSearchProvider,
  })
  if (activeSearch?.credential === "base_url" || settings.webSearch.baseUrl) {
    rows.push({
      kind: "action",
      id: "cap-search-url",
      label: "Search base URL",
      value: settings.webSearch.baseUrl || "(not set)",
      description: "Base URL for your self-hosted search endpoint (e.g. SearXNG).",
      run: () => ctx.openTextInput({
        label: `${activeSearch?.label ?? settings.webSearch.provider} base URL`,
        hint: "Enter save   Esc cancel",
        secret: false,
        multiline: false,
        initialValue: settings.webSearch.baseUrl ?? "",
        onSubmit: async (val) => {
          const trimmed = val.trim()
          if (!trimmed) return "Base URL is required."
          await ctx.mutateSettings("settings.web_search.update", {
            provider: settings.webSearch.provider,
            base_url: trimmed,
          }, "Web search base URL saved.")
          return null
        },
      }),
    })
  }
  if (activeSearch?.requiresApiKey || settings.webSearch.apiKeyHint) {
    rows.push({
      kind: "action",
      id: "cap-search-key",
      label: activeSearch?.credential === "optional_api_key" ? "Search API key (optional)" : "Search API key",
      value: settings.webSearch.apiKeyHint ? `${settings.webSearch.apiKeyHint} (saved)` : "(not set)",
      description: "Enter an API key for the selected web search provider. Delete clears optional keys.",
      run: () => ctx.openTextInput({
        label: `${activeSearch?.label ?? settings.webSearch.provider} API key`,
        hint: "Masked input   Enter save   Esc cancel",
        secret: true,
        multiline: false,
        initialValue: "",
        onSubmit: async (val) => {
          await ctx.mutateSettings("settings.web_search.update", {
            provider: settings.webSearch.provider,
            api_key: val.trim(),
          }, "Web search API key saved.")
          return null
        },
      }),
      onDelete: () => void ctx.mutateSettings(
        "settings.web_search.update",
        { provider: settings.webSearch.provider, api_key: "" },
        "Web search API key cleared.",
      ),
    })
  }
  const toggleJina = () => void ctx.mutateSettings(
    "settings.web_search.update",
    { provider: settings.webSearch.provider, use_jina_reader: !settings.web.useJinaReader },
    `Jina Reader ${!settings.web.useJinaReader ? "enabled" : "disabled"}.`,
  )
  rows.push({
    kind: "action",
    id: "cap-jina",
    label: "Use Jina Reader",
    value: settings.web.useJinaReader ? "On" : "Off",
    tone: settings.web.useJinaReader ? "success" : "muted",
    description: "Route fetched web pages through Jina Reader for cleaner Markdown extraction.",
    run: toggleJina,
    onLeftRight: toggleJina,
  })

  // Image Generation
  rows.push({ kind: "divider", label: "Image generation" })
  const img = settings.imageGeneration
  const toggleImage = () => {
    const nextEnabled = !img.enabled
    const chosenProvider = img.providerConfigured
      ? img.provider
      : (img.providers.find((p) => p.configured)?.name || img.provider || img.providers[0]?.name || "")
    void ctx.mutateSettings(
      "settings.image_generation.update",
      { enabled: nextEnabled, ...(chosenProvider ? { provider: chosenProvider } : {}) },
      `Image generation ${nextEnabled ? "enabled" : "disabled"}.`,
    )
  }
  rows.push({
    kind: "action",
    id: "cap-img-enable",
    label: "Image generation",
    value: img.enabled ? (img.providerConfigured ? "On" : "On (provider needs key)") : "Off",
    tone: img.enabled ? (img.providerConfigured ? "success" : "warning") : "muted",
    description: "Enable or disable image generation (hot-reloads live).",
    run: toggleImage,
    onLeftRight: toggleImage,
  })
  if (img.providers.length > 0) {
    const cycleImgProvider = (dir: -1 | 1 = 1) => {
      const idx = Math.max(0, img.providers.findIndex((p) => p.name === img.provider))
      const next = img.providers[(idx + dir + img.providers.length) % img.providers.length]!
      void ctx.mutateSettings("settings.image_generation.update", {
        enabled: img.enabled,
        provider: next.name,
        ...(next.defaultModel ? { model: next.defaultModel } : {}),
      }, `Image provider: ${next.label}`)
    }
    const activeImgProv = img.providers.find((p) => p.name === img.provider)
    rows.push({
      kind: "action",
      id: "cap-img-provider",
      label: "Image provider",
      value: activeImgProv ? `${activeImgProv.label}${activeImgProv.configured ? "" : " (not configured)"}` : (img.provider || "(none)"),
      description: "Press Enter or ←/→ to choose the image generation provider.",
      run: () => cycleImgProvider(1),
      onLeftRight: cycleImgProvider,
    })
    rows.push({
      kind: "action",
      id: "cap-img-model",
      label: "Image model",
      value: img.model || "(default)",
      description: activeImgProv?.models.length ? `Available: ${activeImgProv.models.join(", ")}` : "Enter the image model identifier.",
      run: () => ctx.openTextInput({
        label: "Image generation model",
        hint: "Enter save   Esc cancel",
        secret: false,
        multiline: false,
        initialValue: img.model,
        onSubmit: async (val) => {
          await ctx.mutateSettings("settings.image_generation.update", {
            enabled: img.enabled,
            provider: img.provider,
            model: val.trim(),
          }, "Image generation model saved.")
          return null
        },
      }),
    })
    const aspectRatios = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"]
    const cycleAspectRatio = (dir: -1 | 1 = 1) => {
      const idx = Math.max(0, aspectRatios.indexOf(img.defaultAspectRatio))
      const next = aspectRatios[(idx + dir + aspectRatios.length) % aspectRatios.length] ?? "1:1"
      void ctx.mutateSettings("settings.image_generation.update", { default_aspect_ratio: next }, `Default aspect ratio: ${next}`)
    }
    rows.push({
      kind: "action",
      id: "cap-img-aspect",
      label: "Default aspect ratio",
      value: img.defaultAspectRatio || "1:1",
      description: "Press Enter or ←/→ to choose the default generated image aspect ratio.",
      run: () => cycleAspectRatio(1),
      onLeftRight: cycleAspectRatio,
    })
  }

  // Voice / Transcription
  rows.push({ kind: "divider", label: "Voice transcription" })
  const tr = settings.transcription
  const toggleVoice = () => void ctx.mutateSettings(
    "settings.transcription.update",
    { enabled: !tr.enabled },
    `Voice transcription ${!tr.enabled ? "enabled" : "disabled"}.`,
  )
  rows.push({
    kind: "action",
    id: "cap-voice-enable",
    label: "Voice transcription",
    value: tr.enabled ? (tr.providerConfigured ? "On" : "On (provider needs key)") : "Off",
    tone: tr.enabled ? (tr.providerConfigured ? "success" : "warning") : "muted",
    description: "Transcribe incoming audio messages and browser voice input.",
    run: toggleVoice,
    onLeftRight: toggleVoice,
  })
  if (tr.providers.length > 0) {
    const cycleVoiceProvider = (dir: -1 | 1 = 1) => {
      const idx = Math.max(0, tr.providers.findIndex((p) => p.name === tr.provider))
      const next = tr.providers[(idx + dir + tr.providers.length) % tr.providers.length]!
      void ctx.mutateSettings("settings.transcription.update", { provider: next.name }, `Voice provider: ${next.label}`)
    }
    const activeVoice = tr.providers.find((p) => p.name === tr.provider)
    rows.push({
      kind: "action",
      id: "cap-voice-provider",
      label: "Voice provider",
      value: activeVoice ? `${activeVoice.label}${activeVoice.configured ? "" : " (not configured)"}` : tr.provider,
      description: "Press Enter or ←/→ to switch transcription providers.",
      run: () => cycleVoiceProvider(1),
      onLeftRight: cycleVoiceProvider,
    })
  }

  // Dream memory
  rows.push({ kind: "divider", label: "Memory" })
  const dreamEnabled = settings.runtimeConfig["agents.defaults.dream.enabled"] === true
  const toggleDream = () => void ctx.saveRuntimeFields(
    { "agents.defaults.dream.enabled": !dreamEnabled },
    `Dream memory consolidation ${!dreamEnabled ? "enabled" : "disabled"}.`,
  )
  rows.push({
    kind: "action",
    id: "cap-dream",
    label: "Dream memory consolidation",
    value: dreamEnabled ? "On" : "Off",
    tone: dreamEnabled ? "success" : "muted",
    description: "Automatically consolidate long-term memory on schedule.",
    run: toggleDream,
    onLeftRight: toggleDream,
  })
  return rows
}

export function runtimeFieldRow(
  ctx: ConfigPageController,
  field: RuntimeFieldSpec,
  runtimeConfig: Record<string, unknown>,
  valueSuffix = "",
): ConfigRow {
  const val = runtimeConfig[field.path]
  const toggleable = field.kind === "boolean" || field.kind === "toggle" || field.kind === "select"
  const formatted = formatRuntimeFieldValue(field, val)
  return {
    kind: "action",
    id: `rt-field:${field.path}`,
    label: field.label,
    value: valueSuffix ? `${formatted}   ${valueSuffix}` : formatted,
    tone: field.kind === "boolean" ? (val === true ? "success" : "muted") : "default",
    description: `${field.path}   ${field.description}`,
    run: () => ctx.editRuntimeField(field),
    onLeftRight: toggleable ? (dir) => ctx.nudgeRuntimeField(field, dir) : undefined,
  }
}

export function buildRuntimeRows(ctx: ConfigPageController): ConfigRow[] {
  const settings = ctx.settings
  if (!settings) return []
  const rc = settings.runtimeConfig
  const rows: ConfigRow[] = [{
    kind: "action",
    id: "rt-back",
    label: "← Configuration",
    description: "Return to Configuration overview.",
    run: () => ctx.navigate("home"),
  }]

  rows.push({ kind: "divider", label: "Quick controls" })
  const restrictField = RUNTIME_FIELDS.find((f) => f.path === "tools.restrict_to_workspace")!
  rows.push(runtimeFieldRow(ctx, restrictField, rc))

  const accessMode = settings.advanced.webuiDefaultAccessMode
  const toggleAccess = () => void ctx.mutateSettings(
    "settings.network_safety.update",
    { webui_default_access_mode: accessMode === "full" ? "default" : "full" },
    `Default session access: ${accessMode === "full" ? "Workspace only" : "Full host"}`,
  )
  rows.push({
    kind: "action",
    id: "rt-access",
    label: "Default session access",
    value: accessMode === "full" ? "Full access" : "Workspace only",
    description: "Default workspace access level for new WebUI and TUI sessions.",
    run: toggleAccess,
    onLeftRight: toggleAccess,
  })

  const sandboxField = RUNTIME_FIELDS.find((f) => f.path === "tools.exec.sandbox")!
  rows.push(runtimeFieldRow(ctx, sandboxField, rc))
  const currentSandbox = typeof rc["tools.exec.sandbox"] === "string" ? rc["tools.exec.sandbox"] : ""
  if (currentSandbox) {
    rows.push({
      kind: "action",
      id: "rt-sandbox-check",
      label: "Check sandbox readiness",
      value: ctx.sandboxCheckNotice ? ctx.sandboxCheckNotice.text : `Verify ${currentSandbox} on this host`,
      tone: ctx.sandboxCheckNotice ? (ctx.sandboxCheckNotice.ok ? "success" : "error") : "default",
      description: "Run a live sandbox readiness check through the gateway.",
      run: () => void ctx.runSandboxCheck(),
    })
  }
  const proxyField = RUNTIME_FIELDS.find((f) => f.path === "network.proxy")!
  rows.push(runtimeFieldRow(ctx, proxyField, rc))

  rows.push({ kind: "divider", label: "All runtime settings" })
  for (const group of RUNTIME_GROUPS) {
    const visibleCount = RUNTIME_FIELDS.filter((f) => f.group === group.id && isRuntimeFieldVisible(f, rc)).length
    rows.push({
      kind: "action",
      id: `rt-group:${group.id}`,
      label: `→ ${group.label}`,
      value: `${visibleCount} setting${visibleCount === 1 ? "" : "s"}`,
      description: group.description,
      run: () => ctx.openRuntimeGroup(group.id),
    })
  }
  return rows
}

export function buildRuntimeGroupRows(ctx: ConfigPageController): ConfigRow[] {
  const settings = ctx.settings
  if (!settings) return []
  const rc = settings.runtimeConfig
  const rows: ConfigRow[] = [{
    kind: "action",
    id: "rt-group-back",
    label: "← Runtime & security",
    description: "Return to Runtime & security overview.",
    run: () => ctx.navigate("runtime"),
  }]
  const fields = RUNTIME_FIELDS.filter((f) => f.group === ctx.runtimeGroupId && isRuntimeFieldVisible(f, rc))
  for (const field of fields) {
    rows.push(runtimeFieldRow(ctx, field, rc))
    if (field.path === "tools.exec.sandbox" && typeof rc[field.path] === "string" && rc[field.path]) {
      rows.push({
        kind: "action",
        id: "rt-group-sandbox-check",
        label: "Check sandbox readiness",
        value: ctx.sandboxCheckNotice ? ctx.sandboxCheckNotice.text : `Verify ${String(rc[field.path])} on this host`,
        tone: ctx.sandboxCheckNotice ? (ctx.sandboxCheckNotice.ok ? "success" : "error") : "default",
        description: "Run a live sandbox readiness check through the gateway.",
        run: () => void ctx.runSandboxCheck(),
      })
    }
  }
  return rows
}

export function buildSearchRows(ctx: ConfigPageController): ConfigRow[] {
  const settings = ctx.settings
  const query = ctx.searchQuery.trim().toLocaleLowerCase()
  const words = query.split(/\s+/).filter(Boolean)
  const rows: ConfigRow[] = []

  const hubs: Array<{ id: string; label: string; value: string; keywords: string; run: () => void }> = [
    { id: "s-models", label: "Models & presets", value: "Primary & fallbacks", keywords: "model preset fallback reasoning temperature context", run: () => ctx.navigate("models") },
    { id: "s-providers", label: "Providers", value: "Accounts, API keys, custom", keywords: "provider oauth api key codex copilot grok openai anthropic claude", run: () => { ctx.navigate("providers"); ctx.checkOAuthAccounts() } },
    { id: "s-channels", label: "Channels", value: "Chat integrations", keywords: "channel telegram discord slack qq wechat feishu dingtalk whatsapp", run: () => { ctx.navigate("channels"); void ctx.loadChannels(true) } },
    { id: "s-capabilities", label: "Capabilities", value: "Web search, image, voice, dream", keywords: "web search image generation voice transcription dream memory", run: () => ctx.navigate("capabilities") },
    { id: "s-runtime", label: "Runtime & security", value: "Workspace, sandbox, proxy", keywords: "workspace sandbox proxy security timezone gateway exec shell", run: () => ctx.navigate("runtime") },
  ]
  const matchedHubs = words.length === 0
    ? hubs
    : hubs.filter((hub) => words.every((w) => `${hub.label} ${hub.keywords}`.toLowerCase().includes(w)))
  for (const hub of matchedHubs) {
    rows.push({
      kind: "action",
      id: hub.id,
      label: `→ ${hub.label}`,
      value: hub.value,
      tone: "accent",
      description: `Jump directly to ${hub.label}.`,
      run: hub.run,
    })
  }

  if (settings) {
    const rc = settings.runtimeConfig
    const groupById = new Map(RUNTIME_GROUPS.map((g) => [g.id, g.label]))
    const rankField = (field: RuntimeFieldSpec): number => {
      if (!query) return 0
      const label = field.label.toLocaleLowerCase()
      const leaf = (field.path.split(".").at(-1) ?? "").toLocaleLowerCase()
      if (label === query || leaf === query) return 0
      if (label.startsWith(query) || leaf.startsWith(query)) return 1
      if (label.includes(query) || leaf.includes(query)) return 2
      return 3
    }
    const matchedFields = RUNTIME_FIELDS
      .filter((field) => isRuntimeFieldVisible(field, rc) && words.every((w) => runtimeFieldSearchText(field).includes(w)))
      .sort((a, b) => rankField(a) - rankField(b))
    if (matchedFields.length > 0) {
      rows.push({ kind: "divider", label: `Runtime settings (${matchedFields.length})` })
      for (const field of matchedFields) {
        const groupLabel = groupById.get(field.group)
        rows.push(runtimeFieldRow(ctx, field, rc, groupLabel ?? ""))
      }
    }
  }

  if (rows.length === 0) {
    rows.push({
      kind: "action",
      id: "search-empty",
      label: "No matching settings",
      value: "Esc back",
      tone: "muted",
      description: "Try another search term or press Esc to go back.",
      run: () => ctx.handleEscape(),
    })
  }
  return rows
}
