import type { SettingsProvider } from "../../../client"
import { cycleModelApi, formatApiLabel, presetDraftFromExisting } from "../drafts"
import { truncateCell } from "../grid"
import {
  DEFERRED_MODEL_LIST_PROVIDERS,
  codexSupportsUltrafast,
  filterProviders,
  formatContextWindow,
  parseContextWindow,
  providerRequestToggles,
  providerStatusBadge,
  reasoningEffortChoices,
} from "../provider-catalog"
import { RUNTIME_GROUPS } from "../runtime-fields"
import type { ConfigRow, PresetDraft, ProviderDraft } from "../types"
import { PAGE_SIZE, safeParseObj, type ConfigPageController } from "./context"

export function buildHomeRows(ctx: ConfigPageController): ConfigRow[] {
  const settings = ctx.settings
  const rows: ConfigRow[] = []
  const configuredProviders = settings?.providers.filter((p) => p.configured && p.modelSelectable) ?? []
  const namedPresets = settings?.modelPresets.filter((p) => !p.isDefault) ?? []
  const activeProvider = ctx.activeConfiguredProvider()
  const hasModel = Boolean(activeProvider && (namedPresets.length > 0 || settings?.agent.model))

  if (hasModel) {
    rows.push({
      kind: "action",
      id: "home-continue",
      label: "Continue chatting",
      value: "Return to chat",
      tone: "success",
      description: "Close configuration and continue chatting with your active model.",
      run: () => ctx.close(),
    })
    const primaryName = settings?.modelCallOrder[0] || settings?.agent.modelPreset || "default"
    const fallbackCount = Math.max(0, (settings?.modelCallOrder.length ?? 0) - 1)
    rows.push({
      kind: "action",
      id: "home-models",
      label: "Models & presets",
      value: `${primaryName}${fallbackCount > 0 ? ` (+${fallbackCount} fallback)` : ""}   ${namedPresets.length} preset${namedPresets.length === 1 ? "" : "s"}`,
      tone: "accent",
      description: "Create, edit, rename, test, delete presets and reorder the fallback call chain.",
      run: () => ctx.navigate("models"),
    })
    rows.push({
      kind: "action",
      id: "home-providers",
      label: "Providers",
      value: `${configuredProviders.length} configured`,
      description: "Add or edit accounts, API keys, local servers, custom endpoints, and test connections.",
      run: () => {
        ctx.navigate("providers")
        ctx.checkOAuthAccounts()
      },
    })
  }

  rows.push({ kind: "divider", label: hasModel ? "Guided setup" : "Quick start" })
  rows.push({
    kind: "action",
    id: "qs-account",
    label: "Sign in with an account",
    value: "Codex   Copilot   Grok",
    tone: hasModel ? "default" : "accent",
    description: "Sign in with OpenAI Codex, GitHub Copilot, or xAI Grok using browser OAuth.",
    run: () => ctx.startQuickStart("account"),
  })
  rows.push({
    kind: "action",
    id: "qs-api",
    label: "Use an API key",
    value: "OpenAI   Anthropic   Gemini   DeepSeek…",
    description: "Connect an API provider, test your credentials live, and configure a model preset.",
    run: () => ctx.startQuickStart("api"),
  })
  rows.push({
    kind: "action",
    id: "qs-local",
    label: "Connect a local model",
    value: "Ollama   LM Studio   vLLM",
    description: "Connect a local OpenAI-compatible model server without an API key.",
    run: () => ctx.startQuickStart("local"),
  })
  rows.push({
    kind: "action",
    id: "qs-custom",
    label: "Add a custom provider",
    value: "OpenAI / Anthropic compatible",
    description: "Add a named custom endpoint with custom base URL, API protocol, and headers.",
    run: () => ctx.openCustomProviderForm({ fromQuickStart: true, returnPage: "home" }),
  })

  rows.push({ kind: "divider", label: "Workspace & settings" })
  const enabledChannels = ctx.channelsLoaded
    ? `${ctx.channels.filter((c) => c.enabled).length} enabled`
    : "Configure & validate"
  rows.push({
    kind: "action",
    id: "home-channels",
    label: "Channels",
    value: enabledChannels,
    description: "Configure, validate, enable, or disable Telegram, Discord, Slack, QQ, WeChat, and more.",
    run: () => {
      ctx.navigate("channels")
      void ctx.loadChannels(true)
    },
  })
  const capSummary = settings
    ? [
        `Web ${settings.web.enable ? "On" : "Off"}`,
        `Image ${settings.imageGeneration.enabled ? "On" : "Off"}`,
        `Voice ${settings.transcription.enabled ? "On" : "Off"}`,
      ].join("   ")
    : ""
  rows.push({
    kind: "action",
    id: "home-capabilities",
    label: "Capabilities",
    value: capSummary,
    description: "Configure web search, image generation (live hot-reload), voice transcription, and Dream memory.",
    run: () => ctx.navigate("capabilities"),
  })
  const wsMode = settings?.advanced.restrictToWorkspace ? "Workspace only" : "Full host"
  rows.push({
    kind: "action",
    id: "home-runtime",
    label: "Runtime & security",
    value: `${wsMode}   ${settings?.advanced.execSandbox || "No sandbox"}   ${RUNTIME_GROUPS.length} groups`,
    description: "Workspace safety, shell sandbox, shared proxy, timezone, execution limits, tools, and gateway.",
    run: () => ctx.navigate("runtime"),
  })
  if (!settings) {
    rows.push({
      kind: "action",
      id: "home-reload",
      label: "Reload configuration",
      value: "Retry",
      description: "Retry loading configuration from the gateway.",
      run: () => void ctx.loadAll(),
    })
  }
  return rows
}

export function buildModelsRows(ctx: ConfigPageController): ConfigRow[] {
  const settings = ctx.settings
  if (!settings) return []
  const rows: ConfigRow[] = [{
    kind: "action",
    id: "models-back",
    label: "← Configuration",
    description: "Return to Configuration overview.",
    run: () => ctx.navigate("home"),
  }]

  if (!settings.modelCallOrderEditable && settings.modelConfigurationMigratable) {
    rows.push({
      kind: "action",
      id: "models-migrate",
      label: "Convert legacy model config to presets",
      value: settings.agent.model,
      tone: "warning",
      description: "Materialize your legacy default model into named presets to enable fallback call order.",
      run: () => void ctx.migrateLegacyModels(),
    })
  }

  const namedPresets = settings.modelPresets.filter((p) => !p.isDefault)
  const byName = new Map(namedPresets.map((p) => [p.name, p]))
  const orderedNames = settings.modelCallOrder.filter((name) => byName.has(name))
  const orderedSet = new Set(orderedNames)
  const unordered = namedPresets.filter((p) => !orderedSet.has(p.name))

  rows.push({ kind: "divider", label: "Model call order (Primary → Fallbacks)" })
  if (orderedNames.length === 0) {
    rows.push({
      kind: "action",
      id: "models-empty",
      label: "No model presets configured yet",
      value: "+ Create preset",
      tone: "accent",
      description: "Create your first named model preset.",
      run: () => ctx.beginCreatePreset("models"),
    })
  } else {
    orderedNames.forEach((name, idx) => {
      const preset = byName.get(name)!
      const role = idx === 0 ? "1. Primary" : `${idx + 1}. Fallback`
      const providerLabel = ctx.findProvider(preset.provider)?.label ?? preset.provider
      rows.push({
        kind: "action",
        id: `preset-order:${idx}:${name}`,
        label: `${role}   ${preset.name}`,
        value: `${providerLabel}   ${preset.model}`,
        tone: idx === 0 ? "success" : "default",
        description: `Enter edit   p set primary   [ / ] reorder   f remove fallback   t test reply${idx > 0 ? "   d delete" : ""}`,
        run: () => ctx.openEditPreset(preset, "models"),
        onShortcut: (shortcut) => ctx.handlePresetRowShortcut(preset, idx, orderedNames, shortcut),
      })
    })
  }

  if (unordered.length > 0) {
    rows.push({ kind: "divider", label: "Other saved presets (not in fallback order)" })
    for (const preset of unordered) {
      const providerLabel = ctx.findProvider(preset.provider)?.label ?? preset.provider
      rows.push({
        kind: "action",
        id: `preset-other:${preset.name}`,
        label: preset.name,
        value: `${providerLabel}   ${preset.model}`,
        tone: "muted",
        description: "Enter edit   p set primary   f add to fallback order   t test reply   d delete",
        run: () => ctx.openEditPreset(preset, "models"),
        onShortcut: (shortcut) => ctx.handlePresetRowShortcut(preset, -1, orderedNames, shortcut),
      })
    }
  }

  rows.push({ kind: "divider", label: "Actions" })
  rows.push({
    kind: "action",
    id: "models-new",
    label: "+ New model preset",
    value: "Choose provider & model",
    tone: "accent",
    description: "Create a new named model preset with smart defaults.",
    run: () => ctx.beginCreatePreset("models"),
  })
  rows.push({
    kind: "action",
    id: "models-manage-providers",
    label: "Manage providers",
    value: `${settings.providers.filter((p) => p.configured && p.modelSelectable).length} configured`,
    description: "Add accounts, API keys, local servers, or custom providers.",
    run: () => {
      ctx.navigate("providers")
      ctx.checkOAuthAccounts()
    },
  })
  return rows
}

export function buildProvidersRows(ctx: ConfigPageController): ConfigRow[] {
  const settings = ctx.settings
  if (!settings) return []
  const rows: ConfigRow[] = [{
    kind: "action",
    id: "providers-back",
    label: "← Configuration",
    description: "Return to Configuration overview.",
    run: () => ctx.navigate("home"),
  }]

  const configured = settings.providers
    .filter((p) => p.configured && p.modelSelectable)
    .sort((a, b) => a.label.localeCompare(b.label))
  rows.push({ kind: "divider", label: "Configured providers" })
  if (configured.length === 0) {
    rows.push({
      kind: "action",
      id: "providers-empty",
      label: "No providers configured yet",
      value: "+ Add provider",
      tone: "accent",
      description: "Connect an OAuth account, API key provider, local server, or custom endpoint.",
      run: () => ctx.openProviderPicker("all", { fromQuickStart: false, returnPage: "providers" }),
    })
  } else {
    for (const provider of configured) {
      const badge = providerStatusBadge(provider, ctx.oauthAccess.get(provider.name))
      rows.push({
        kind: "action",
        id: `provider:${provider.name}`,
        label: provider.label,
        value: badge.text,
        tone: badge.tone,
        description: provider.authType === "oauth"
          ? "Press Enter to check account status, re-authorize, sign out, or adjust options."
          : "Press Enter to edit credentials, test connection, or configure advanced request options.",
        run: () => ctx.openProviderConnect(provider.name, { fromQuickStart: false, returnPage: "providers" }),
      })
    }
  }

  rows.push({ kind: "divider", label: "Add & refresh" })
  rows.push({
    kind: "action",
    id: "providers-add",
    label: "+ Add provider",
    value: "OAuth   API key   Local",
    tone: "accent",
    description: "Search and add any built-in provider.",
    run: () => ctx.openProviderPicker("all", { fromQuickStart: false, returnPage: "providers" }),
  })
  rows.push({
    kind: "action",
    id: "providers-add-custom",
    label: "+ Add custom provider",
    value: "OpenAI / Anthropic compatible",
    description: "Add a named custom endpoint with your own base URL and headers.",
    run: () => ctx.openCustomProviderForm({ fromQuickStart: false, returnPage: "providers" }),
  })
  rows.push({
    kind: "action",
    id: "providers-recheck",
    label: "Reload & check OAuth accounts",
    tone: "muted",
    description: "Verify saved OAuth tokens against live provider model catalogs.",
    run: () => void ctx.refreshSettings(false).then(() => {
      ctx.checkOAuthAccounts(undefined, true)
      ctx.rebuildAndRender()
    }),
  })
  return rows
}

export function buildSetupProviderRows(ctx: ConfigPageController): ConfigRow[] {
  const settings = ctx.settings
  if (!settings) return []
  const matches = filterProviders(settings.providers, ctx.providerQuery, ctx.providerGroupFilter)
  const total = matches.length
  const maxOffset = Math.max(0, Math.floor(Math.max(0, total - 1) / PAGE_SIZE) * PAGE_SIZE)
  if (ctx.providerOffset > maxOffset) ctx.providerOffset = maxOffset
  const slice = matches.slice(ctx.providerOffset, ctx.providerOffset + PAGE_SIZE)

  const rows: ConfigRow[] = []
  if (slice.length === 0) {
    rows.push({
      kind: "action",
      id: "provider-none",
      label: "No matching providers",
      value: "Add custom provider instead",
      tone: "muted",
      description: "Clear your filter or add a custom OpenAI/Anthropic-compatible provider.",
      run: () => ctx.openCustomProviderForm({ fromQuickStart: ctx.setupContext.fromQuickStart, returnPage: "setup-provider" }),
    })
  } else {
    for (const provider of slice) {
      const badge = providerStatusBadge(provider, ctx.oauthAccess.get(provider.name))
      rows.push({
        kind: "action",
        id: `pick-provider:${provider.name}`,
        label: provider.label,
        value: badge.text,
        tone: badge.tone,
        description: provider.authType === "oauth"
          ? `Sign in or use saved ${provider.label} OAuth credentials.`
          : provider.isLocal
            ? `Connect to ${provider.label} (${provider.defaultApiBase || "local endpoint"}).`
            : `Configure ${provider.label} credentials and test connection.`,
        run: () => ctx.openProviderConnect(provider.name, ctx.setupContext),
      })
    }
  }

  if (ctx.providerOffset > 0) {
    rows.push({
      kind: "action",
      id: "provider-prev",
      label: "Previous results",
      value: `${ctx.providerOffset - PAGE_SIZE + 1}–${ctx.providerOffset} of ${total}`,
      tone: "muted",
      description: "Show the previous page of providers.",
      run: () => {
        ctx.providerOffset = Math.max(0, ctx.providerOffset - PAGE_SIZE)
        ctx.resetSelection()
        ctx.rebuildAndRender()
      },
    })
  }
  if (ctx.providerOffset + PAGE_SIZE < total) {
    rows.push({
      kind: "action",
      id: "provider-next",
      label: "More results",
      value: `${Math.min(total, ctx.providerOffset + PAGE_SIZE)} / ${total}`,
      tone: "muted",
      description: "Show the next page of providers.",
      run: () => {
        ctx.providerOffset += PAGE_SIZE
        ctx.resetSelection()
        ctx.rebuildAndRender()
      },
    })
  }

  rows.push({ kind: "divider", label: "Other options" })
  if (ctx.providerGroupFilter !== "account") {
    rows.push({
      kind: "action",
      id: "provider-custom",
      label: "+ Custom provider",
      value: "Any OpenAI / Anthropic URL",
      tone: "accent",
      description: "Add a custom provider endpoint with its own display name and API base URL.",
      run: () => ctx.openCustomProviderForm({ fromQuickStart: ctx.setupContext.fromQuickStart, returnPage: "setup-provider" }),
    })
  }
  if (ctx.providerGroupFilter === "account" || ctx.providerGroupFilter === "all") {
    rows.push({
      kind: "action",
      id: "provider-reload",
      label: "Reload providers & check accounts",
      description: "Refresh saved OAuth account checks against live provider catalogs.",
      run: () => void ctx.refreshSettings(false).then(() => {
        ctx.checkOAuthAccounts(undefined, true)
        ctx.rebuildAndRender()
      }),
    })
  }
  rows.push({
    kind: "action",
    id: "provider-back",
    label: ctx.setupContext.returnPage === "providers" ? "← Providers" : "← Configuration",
    description: "Go back.",
    run: () => ctx.navigate(ctx.setupContext.returnPage),
  })
  return rows
}

const ENDPOINT_REGIONS: Record<string, string> = {
  cn: "Mainland China", global: "Global", worldwide: "Worldwide",
  beijing: "Beijing", hk: "Hong Kong", sg: "Singapore",
  virginia: "US (Virginia)", us: "US", eu: "Europe",
}

export function buildSetupConnectRows(ctx: ConfigPageController): ConfigRow[] {
  const provider = ctx.findProvider(ctx.activeProviderName)
  const draft = ctx.providerDraft
  if (!provider || !draft) return []
  if (provider.authType === "oauth") return buildOAuthConnectRows(ctx, provider, draft)

  const rows: ConfigRow[] = []
  if (provider.isCustom) {
    rows.push({
      kind: "action",
      id: "connect-name",
      label: "Provider name",
      value: draft.displayName || "(required)",
      description: "Display name shown in provider and model pickers.",
      run: () => ctx.openTextInput({
        label: "Provider display name",
        hint: "Enter apply   Esc cancel",
        secret: false,
        initialValue: draft.displayName,
        onSubmit: (val) => { draft.displayName = val.trim(); return null },
      }),
    })
  }

  const choices = provider.endpointChoices
  const hasChoices = choices.length > 1
  const defaultBase = hasChoices && provider.apiBaseRequired ? "" : provider.defaultApiBase ?? ""
  const base = draft.apiBase || defaultBase
  if (hasChoices) {
    const indexFor = (url: string) => {
      const value = url.trim().replace(/\/+$/, "")
      return choices.findIndex((c) => c.apiBase === value || c.aliases.includes(value))
    }
    const index = indexFor(base)
    const choice = choices[index]
    const cycle = (delta: -1 | 1) => {
      const next = index < 0
        ? (delta === 1 ? 0 : choices.length - 1)
        : (index + delta + choices.length) % choices.length
      // Keep aliases and implicit defaults when returning to a saved endpoint.
      const saved = provider.apiBase ?? (provider.configured ? defaultBase : "")
      draft.apiBase = indexFor(saved) === next ? (provider.apiBase ?? "") : choices[next]!.apiBase
      ctx.clearProviderTest()
      ctx.rebuildAndRender()
    }
    rows.push({
      kind: "action",
      id: "connect-endpoint",
      label: "API endpoint",
      value: choice
        ? [ENDPOINT_REGIONS[choice.region] ?? choice.region, choice.plan].filter(Boolean).join(" / ") || "Standard API"
        : base ? "Custom URL" : "Choose an endpoint",
      tone: base ? "default" : "warning",
      description: "Use ←/→ to select the region or plan for your key, or edit the URL below.",
      run: () => cycle(1),
      onLeftRight: cycle,
    })
  }

  if (!provider.isLocal || draft.showAdvanced || provider.apiKeyHint || draft.apiKey) {
    const keyValue = draft.apiKeyEdited
      ? (draft.apiKey ? "•••••••• (draft)" : "(will clear)")
      : provider.apiKeyHint
        ? `${provider.apiKeyHint} (saved)`
        : provider.apiKeyRequired ? "(required)" : "(optional)"
    rows.push({
      kind: "action",
      id: "connect-key",
      label: provider.apiKeyRequired ? "API key" : "API key (optional)",
      value: keyValue,
      tone: provider.apiKeyRequired && !provider.apiKeyHint && !draft.apiKey ? "warning" : "default",
      description: "Press Enter to enter or replace the API key. Press Delete to clear a saved key.",
      run: () => ctx.openTextInput({
        label: `${provider.label} API key`,
        hint: "Masked input   Enter apply   Esc cancel",
        secret: true,
        initialValue: draft.apiKey,
        onSubmit: (val) => {
          draft.apiKey = val.trim()
          draft.apiKeyEdited = true
          ctx.clearProviderTest()
          return null
        },
      }),
      onDelete: () => {
        draft.apiKey = ""
        draft.apiKeyEdited = true
        ctx.clearProviderTest()
        ctx.setFeedback("API key marked to clear on save.", "warning")
        ctx.rebuildAndRender()
      },
    })
  }

  if (hasChoices || provider.apiBaseRequired || provider.isLocal || provider.isCustom || draft.apiBase || draft.showAdvanced) {
    rows.push({
      kind: "action",
      id: "connect-base",
      label: provider.apiBaseRequired || provider.isLocal ? "API base URL" : "API base URL (optional)",
      value: base || (provider.apiBaseRequired ? "(required)" : "(default)"),
      description: defaultBase
        ? `Endpoint URL. Default: ${defaultBase}`
        : "Full HTTP(S) base URL for this provider.",
      run: () => ctx.openTextInput({
        label: `${provider.label} API base URL`,
        hint: "Must start with http:// or https://   Enter apply   Esc cancel",
        secret: false,
        initialValue: base,
        onSubmit: (val) => {
          const trimmed = val.trim()
          if (trimmed && !/^https?:\/\//i.test(trimmed)) return "API base URL must start with http:// or https://"
          draft.apiBase = trimmed
          ctx.clearProviderTest()
          return null
        },
      }),
    })
  }

  const advFields = new Set(provider.advancedFields)
  if (advFields.has("region")) {
    rows.push({
      kind: "action",
      id: "connect-region",
      label: "AWS Region",
      value: draft.region || "(default)",
      description: "AWS Bedrock region (e.g. us-east-1).",
      run: () => ctx.openTextInput({
        label: "AWS Region",
        hint: "Enter apply   Esc cancel",
        secret: false,
        initialValue: draft.region,
        onSubmit: (val) => { draft.region = val.trim(); return null },
      }),
    })
  }
  if (advFields.has("profile")) {
    rows.push({
      kind: "action",
      id: "connect-profile",
      label: "AWS Profile",
      value: draft.profile || "(default)",
      description: "Optional named AWS CLI profile.",
      run: () => ctx.openTextInput({
        label: "AWS Profile",
        hint: "Enter apply   Esc cancel",
        secret: false,
        initialValue: draft.profile,
        onSubmit: (val) => { draft.profile = val.trim(); return null },
      }),
    })
  }

  for (const toggle of providerRequestToggles(provider)) {
    const parsedBody = draft.extraBody.trim() ? safeParseObj(draft.extraBody) : null
    const enabled = toggle.isEnabled(parsedBody)
    const flip = () => {
      const applied = toggle.apply(parsedBody, !enabled)
      draft.extraBody = Object.keys(applied.extraBody).length > 0 ? JSON.stringify(applied.extraBody, null, 2) : ""
      if (applied.forceResponses) {
        draft.api = { supported_apis: ["responses"], preferred_api: "responses" }
        ctx.clearProviderTest()
      }
      ctx.rebuildAndRender()
    }
    rows.push({
      kind: "action",
      id: `connect-opt:${toggle.id}`,
      label: toggle.label,
      value: enabled ? "On" : "Off",
      tone: enabled ? "success" : "muted",
      description: toggle.description,
      run: flip,
      onLeftRight: flip,
    })
  }

  if (provider.providerApiConfigurable && provider.adapterRequestApis.length > 1) {
    const cycle = () => {
      draft.api = cycleModelApi(provider.adapterRequestApis, draft.api)
      ctx.clearProviderTest()
      ctx.rebuildAndRender()
    }
    rows.push({
      kind: "action",
      id: "connect-api",
      label: "Preferred API protocol",
      value: formatApiLabel(draft.api?.preferred_api ?? null),
      description: "Choose which wire API protocol this provider uses by default.",
      run: cycle,
      onLeftRight: cycle,
    })
  }

  const hasAdvanced = advFields.has("use_proxy")
    || advFields.has("thinking_style")
    || advFields.has("extra_headers")
    || advFields.has("extra_query")
    || advFields.has("extra_body")
    || (!provider.apiBaseRequired && !provider.isLocal && !provider.isCustom)
  if (hasAdvanced) {
    rows.push({
      kind: "action",
      id: "connect-adv-toggle",
      label: draft.showAdvanced ? "▾ Advanced options" : "▸ Advanced options",
      value: draft.useProxy ? "Proxy On" : "Proxy, headers, overrides",
      tone: "muted",
      description: "Show or hide proxy, custom endpoint, reasoning format, and extra request headers/body.",
      run: () => { draft.showAdvanced = !draft.showAdvanced; ctx.rebuildAndRender() },
    })
    if (draft.showAdvanced) {
      if (advFields.has("use_proxy")) {
        const toggleProxy = () => {
          draft.useProxy = !draft.useProxy
          ctx.clearProviderTest()
          ctx.rebuildAndRender()
        }
        rows.push({
          kind: "action",
          id: "connect-proxy",
          label: "Use shared proxy",
          value: draft.useProxy ? "On" : "Off",
          tone: draft.useProxy ? "success" : "muted",
          description: "Route requests to this provider through network.proxy.",
          run: toggleProxy,
          onLeftRight: toggleProxy,
        })
      }
      if (advFields.has("thinking_style")) {
        const styles = ["", "thinking_type", "enable_thinking", "reasoning_split"]
        const cycleStyle = (dir: -1 | 1 = 1) => {
          const idx = Math.max(0, styles.indexOf(draft.thinkingStyle))
          draft.thinkingStyle = styles[(idx + dir + styles.length) % styles.length] ?? ""
          ctx.rebuildAndRender()
        }
        rows.push({
          kind: "action",
          id: "connect-thinking",
          label: "Reasoning format",
          value: draft.thinkingStyle || "Default",
          description: "Request parameter format used for reasoning models on custom endpoints.",
          run: () => cycleStyle(1),
          onLeftRight: cycleStyle,
        })
      }
      if (advFields.has("extra_headers")) {
        rows.push(ctx.jsonDraftRow("connect-headers", "Extra headers (JSON)", draft.extraHeaders, (val) => {
          draft.extraHeaders = val
          ctx.clearProviderTest()
        }))
      }
      if (advFields.has("extra_query")) {
        rows.push(ctx.jsonDraftRow("connect-query", "Extra query params (JSON)", draft.extraQuery, (val) => {
          draft.extraQuery = val
          ctx.clearProviderTest()
        }))
      }
      if (advFields.has("extra_body")) {
        rows.push(ctx.jsonDraftRow("connect-body", "Extra body fields (JSON)", draft.extraBody, (val) => { draft.extraBody = val }))
      }
    }
  }

  rows.push({ kind: "divider", label: provider.connectionTestSupported ? "Verify & save" : "Save" })
  if (provider.connectionTestSupported) rows.push({
    kind: "action",
    id: "connect-test",
    label: "Test connection",
    value: ctx.providerTestNotice?.text ?? "Check endpoint and credentials",
    tone: ctx.providerTestNotice?.tone ?? "default",
    description: "Test your draft or saved credentials before saving (no chat tokens billed).",
    run: () => void ctx.runProviderConnectionTest(provider, draft),
  })
  rows.push({
    kind: "action",
    id: "connect-save",
    label: ctx.setupContext.fromQuickStart ? "Save & configure preset" : "Save provider",
    value: "Ctrl+S",
    tone: "accent",
    description: "Save provider settings live (no restart needed).",
    run: () => void ctx.saveCurrentProvider(),
  })
  rows.push({
    kind: "action",
    id: "connect-back",
    label: ctx.setupContext.fromQuickStart ? "← Choose another provider" : "← Back",
    description: "Discard unsaved provider edits and go back.",
    run: () => ctx.handleEscape(),
  })
  return rows
}

function buildOAuthConnectRows(
  ctx: ConfigPageController,
  provider: SettingsProvider,
  draft: ProviderDraft,
): ConfigRow[] {
  const rows: ConfigRow[] = []
  const flow = ctx.oauthFlow && ctx.oauthFlow.provider === provider.name ? ctx.oauthFlow : null
  const badge = providerStatusBadge(provider, ctx.oauthAccess.get(provider.name))

  if (flow) {
    if (flow.completionInput === "device_code" && flow.userCode) {
      rows.push({
        kind: "action",
        id: "oauth-copy-code",
        label: "Device code",
        value: `${flow.userCode}   (Enter to copy)`,
        tone: "accent",
        description: "Enter this code on GitHub to authorize nanobot. Waiting for approval automatically…",
        run: () => void ctx.copyAndNotify(flow.userCode!, `Copied device code ${flow.userCode}`),
      })
    }
    rows.push({
      kind: "action",
      id: "oauth-open-browser",
      label: "Open sign-in page in browser",
      value: flow.completionInput === "device_code" ? "github.com/login/device" : "Launch browser",
      tone: "accent",
      description: "Open the provider authorization page in your default browser.",
      run: () => void ctx.launchBrowser(flow.authorizationUrl),
    })
    if (flow.completionInput === "authorization_code") {
      rows.push({
        kind: "action",
        id: "oauth-paste-code",
        label: "Paste authorization code",
        value: ctx.oauthSubmitted ? "Verifying…" : "Enter code",
        tone: "accent",
        description: "Paste the authorization code shown after signing in to finish.",
        run: () => ctx.openOAuthManualInput(flow),
      })
    }
    rows.push({
      kind: "action",
      id: "oauth-help-toggle",
      label: ctx.oauthManualHelp ? "▾ Browser didn't open / remote terminal" : "▸ Browser didn't open / remote terminal",
      tone: "muted",
      description: "Show manual link copy, callback paste, or restart options.",
      run: () => { ctx.oauthManualHelp = !ctx.oauthManualHelp; ctx.rebuildAndRender() },
    })
    if (ctx.oauthManualHelp) {
      rows.push({
        kind: "action",
        id: "oauth-copy-url",
        label: "Copy sign-in link",
        value: truncateCell(flow.authorizationUrl, 34),
        description: "Copy the authorization URL to your clipboard to open on another device.",
        run: () => void ctx.copyAndNotify(flow.authorizationUrl, "Copied sign-in URL to clipboard."),
      })
      if (flow.completionInput === "callback_url") {
        rows.push({
          kind: "action",
          id: "oauth-paste-callback",
          label: "Paste callback URL",
          value: "http://localhost:1455/auth/callback?…",
          description: "Paste the full redirect URL from your browser address bar after sign-in.",
          run: () => ctx.openOAuthManualInput(flow),
        })
      }
      rows.push({
        kind: "action",
        id: "oauth-restart",
        label: "Restart sign-in",
        description: "Cancel this authorization flow and start a fresh one.",
        run: () => void ctx.startOAuthLogin(provider),
      })
    }
    rows.push({
      kind: "action",
      id: "oauth-cancel",
      label: "Cancel sign-in",
      value: "Esc",
      tone: "muted",
      description: "Stop waiting for browser authorization and release listeners.",
      run: () => {
        ctx.cancelOAuthFlow()
        ctx.resetSelection()
        ctx.setFeedback("Sign-in cancelled.", "muted")
        ctx.rebuildAndRender()
      },
    })
    return rows
  }

  rows.push({
    kind: "action",
    id: "oauth-status",
    label: "Account status",
    value: badge.text,
    tone: badge.tone,
    description: "Press Enter to re-check live account access against the provider model catalog.",
    run: () => ctx.checkOAuthAccounts(provider.name, true),
  })
  if (provider.configured && ctx.setupContext.fromQuickStart) {
    rows.push({
      kind: "action",
      id: "oauth-continue",
      label: "Continue with saved account",
      value: "Choose model & preset",
      tone: "success",
      description: "Proceed to configure a model preset using this signed-in account.",
      run: () => ctx.beginCreatePreset("setup-connect", provider.name, true),
    })
  }
  if (provider.oauthLoginSupported) {
    rows.push({
      kind: "action",
      id: "oauth-signin",
      label: provider.configured ? `Sign in again to ${provider.label}` : `Sign in to ${provider.label}`,
      value: "Browser OAuth",
      tone: provider.configured ? "default" : "accent",
      description: "Start an interactive OAuth sign-in flow in your browser.",
      run: () => void ctx.startOAuthLogin(provider),
    })
  }
  if (provider.configured) {
    rows.push({
      kind: "action",
      id: "oauth-signout",
      label: `Sign out of ${provider.label}`,
      value: "Remove stored token",
      tone: "warning",
      description: "Remove the saved OAuth token from this machine.",
      run: () => void ctx.logoutOAuth(provider),
    })
  }

  const advFields = new Set(provider.advancedFields)
  const toggles = providerRequestToggles(provider)
  if (advFields.has("use_proxy") || toggles.length > 0) {
    rows.push({ kind: "divider", label: "Provider options" })
    for (const toggle of toggles) {
      const parsedBody = draft.extraBody.trim() ? safeParseObj(draft.extraBody) : null
      const enabled = toggle.isEnabled(parsedBody)
      const flip = () => {
        const applied = toggle.apply(parsedBody, !enabled)
        draft.extraBody = Object.keys(applied.extraBody).length > 0 ? JSON.stringify(applied.extraBody, null, 2) : ""
        void ctx.saveCurrentProvider(false)
      }
      rows.push({
        kind: "action",
        id: `oauth-opt:${toggle.id}`,
        label: toggle.label,
        value: enabled ? "On" : "Off",
        tone: enabled ? "success" : "muted",
        description: toggle.description,
        run: flip,
        onLeftRight: flip,
      })
    }
    if (advFields.has("use_proxy")) {
      const toggleProxy = () => { draft.useProxy = !draft.useProxy; void ctx.saveCurrentProvider(false) }
      rows.push({
        kind: "action",
        id: "oauth-proxy",
        label: "Use shared proxy",
        value: draft.useProxy ? "On" : "Off",
        tone: draft.useProxy ? "success" : "muted",
        description: "Route OAuth token refresh and model calls through network.proxy.",
        run: toggleProxy,
        onLeftRight: toggleProxy,
      })
    }
  }
  rows.push({
    kind: "action",
    id: "oauth-back",
    label: ctx.setupContext.fromQuickStart ? "← Choose another provider" : "← Providers",
    description: "Go back.",
    run: () => ctx.handleEscape(),
  })
  return rows
}

export function buildCustomProviderRows(ctx: ConfigPageController): ConfigRow[] {
  const draft = ctx.providerDraft
  if (!draft) return []
  const cycleApi = () => {
    draft.api = cycleModelApi(ctx.findProvider("custom")?.adapterRequestApis ?? [], draft.api)
    ctx.clearProviderTest()
    ctx.rebuildAndRender()
  }
  const rows: ConfigRow[] = [
    {
      kind: "action",
      id: "custom-name",
      label: "Display name",
      value: draft.displayName || "(required, e.g. My Gateway)",
      tone: !draft.displayName ? "warning" : "default",
      description: "Friendly name for this custom provider.",
      run: () => ctx.openTextInput({
        label: "Custom provider name",
        hint: "Enter apply   Esc cancel",
        secret: false,
        initialValue: draft.displayName,
        onSubmit: (val) => { draft.displayName = val.trim(); return null },
      }),
    },
    {
      kind: "action",
      id: "custom-base",
      label: "API base URL",
      value: draft.apiBase || "(required, https://…/v1)",
      tone: !draft.apiBase ? "warning" : "default",
      description: "OpenAI- or Anthropic-compatible HTTP(S) base URL.",
      run: () => ctx.openTextInput({
        label: "API base URL",
        hint: "Must start with http:// or https://   Enter apply   Esc cancel",
        secret: false,
        initialValue: draft.apiBase,
        onSubmit: (val) => {
          const trimmed = val.trim()
          if (trimmed && !/^https?:\/\//i.test(trimmed)) return "Must start with http:// or https://"
          draft.apiBase = trimmed
          ctx.clearProviderTest()
          return null
        },
      }),
    },
    {
      kind: "action",
      id: "custom-key",
      label: "API key (optional)",
      value: draft.apiKey ? "•••••••• (draft)" : "(none)",
      description: "Optional bearer token / API key for this custom endpoint.",
      run: () => ctx.openTextInput({
        label: "Custom provider API key",
        hint: "Masked input   Enter apply   Esc cancel",
        secret: true,
        initialValue: draft.apiKey,
        onSubmit: (val) => { draft.apiKey = val.trim(); ctx.clearProviderTest(); return null },
      }),
    },
    {
      kind: "action",
      id: "custom-api",
      label: "API protocol",
      value: formatApiLabel(draft.api?.preferred_api ?? null),
      description: "Choose default protocol (Auto, Chat Completions, Responses, or Messages).",
      run: cycleApi,
      onLeftRight: cycleApi,
    },
    {
      kind: "action",
      id: "custom-adv",
      label: draft.showAdvanced ? "▾ Advanced options" : "▸ Advanced options",
      value: draft.useProxy ? "Proxy On" : "Proxy, reasoning format, headers",
      tone: "muted",
      description: "Configure proxy, reasoning parameter format, and custom headers/body/query.",
      run: () => { draft.showAdvanced = !draft.showAdvanced; ctx.rebuildAndRender() },
    },
  ]
  if (draft.showAdvanced) {
    const styles = ["", "thinking_type", "enable_thinking", "reasoning_split"]
    const cycleStyle = (dir: -1 | 1 = 1) => {
      const idx = Math.max(0, styles.indexOf(draft.thinkingStyle))
      draft.thinkingStyle = styles[(idx + dir + styles.length) % styles.length] ?? ""
      ctx.rebuildAndRender()
    }
    const toggleProxy = () => {
      draft.useProxy = !draft.useProxy
      ctx.clearProviderTest()
      ctx.rebuildAndRender()
    }
    rows.push(
      {
        kind: "action",
        id: "custom-proxy",
        label: "Use shared proxy",
        value: draft.useProxy ? "On" : "Off",
        tone: draft.useProxy ? "success" : "muted",
        description: "Route requests through network.proxy.",
        run: toggleProxy,
        onLeftRight: toggleProxy,
      },
      {
        kind: "action",
        id: "custom-thinking",
        label: "Reasoning format",
        value: draft.thinkingStyle || "Default",
        description: "Reasoning parameter format for custom OpenAI-compatible servers.",
        run: () => cycleStyle(1),
        onLeftRight: cycleStyle,
      },
      ctx.jsonDraftRow("custom-headers", "Extra headers (JSON)", draft.extraHeaders, (val) => {
        draft.extraHeaders = val
        ctx.clearProviderTest()
      }),
      ctx.jsonDraftRow("custom-query", "Extra query params (JSON)", draft.extraQuery, (val) => {
        draft.extraQuery = val
        ctx.clearProviderTest()
      }),
      ctx.jsonDraftRow("custom-body", "Extra body fields (JSON)", draft.extraBody, (val) => { draft.extraBody = val }),
    )
  }
  rows.push(
    { kind: "divider", label: "Verify & create" },
    {
      kind: "action",
      id: "custom-test",
      label: "Test connection",
      value: ctx.providerTestNotice ? ctx.providerTestNotice.text : "Probe /models endpoint",
      tone: ctx.providerTestNotice?.tone ?? "default",
      description: "Verify endpoint reachability and credentials before creating the provider.",
      run: () => void ctx.runProviderConnectionTest(null, draft),
    },
    {
      kind: "action",
      id: "custom-save",
      label: ctx.setupContext.fromQuickStart ? "Create provider & configure preset" : "Create custom provider",
      value: "Ctrl+S",
      tone: "accent",
      description: "Save this custom provider live.",
      run: () => void ctx.saveCustomProvider(),
    },
    {
      kind: "action",
      id: "custom-back",
      label: "← Back",
      description: "Cancel creating a custom provider.",
      run: () => ctx.handleEscape(),
    },
  )
  return rows
}

export function buildSetupPresetRows(ctx: ConfigPageController): ConfigRow[] {
  const draft = ctx.presetDraft
  const settings = ctx.settings
  if (!draft || !settings) return []
  const provider = ctx.findProvider(draft.provider)
  const existingPreset = draft.originalName
    ? settings.modelPresets.find((p) => !p.isDefault && p.name === draft.originalName) ?? null
    : null
  const configuredProviders = settings.providers.filter((p) => p.configured && p.modelSelectable)
  const rows: ConfigRow[] = [
    {
      kind: "action",
      id: "preset-name",
      label: "Preset name",
      value: draft.name || "(auto-filled when you pick a model)",
      tone: !draft.name ? "warning" : "default",
      description: "Unique name used everywhere, including /model commands.",
      run: () => ctx.openTextInput({
        label: "Preset name",
        hint: "1–48 characters, cannot be 'default'   Enter apply   Esc cancel",
        secret: false,
        initialValue: draft.name,
        onSubmit: (val) => {
          const trimmed = val.trim()
          if (!trimmed) return "Preset name is required."
          if (trimmed.toLowerCase() === "default") return 'Preset name "default" is reserved.'
          if (trimmed.length > 48) return "Preset name must be 48 characters or fewer."
          draft.name = trimmed
          draft.nameTouched = true
          return null
        },
      }),
    },
    {
      kind: "action",
      id: "preset-provider",
      label: "Provider",
      value: provider?.label ?? (draft.provider || "(choose provider)"),
      description: configuredProviders.length > 1
        ? "Press Enter or ←/→ to switch among your configured providers."
        : "Connected provider for this model preset.",
      run: () => ctx.cyclePresetProvider(1),
      onLeftRight: (dir) => ctx.cyclePresetProvider(dir),
    },
    {
      kind: "action",
      id: "preset-model",
      label: "Model",
      value: draft.model || "(choose or enter model ID)",
      tone: !draft.model ? "accent" : "default",
      description: "Browse live models from this provider or enter a custom model ID.",
      run: () => ctx.openModelPicker(),
    },
    {
      kind: "action",
      id: "preset-vision",
      label: "Image input (Vision)",
      value: draft.supportsImages ? "On" : "Off",
      tone: draft.supportsImages ? "success" : "muted",
      description: "Whether this model accepts image attachments directly.",
      run: () => { draft.supportsImages = !draft.supportsImages; ctx.rebuildAndRender() },
      onLeftRight: () => { draft.supportsImages = !draft.supportsImages; ctx.rebuildAndRender() },
    },
  ]

  const efforts = reasoningEffortChoices(ctx.selectedModelInfo, existingPreset)
  if (efforts.length > 1) {
    const cycleEffort = (dir: -1 | 1 = 1) => {
      const idx = Math.max(0, efforts.indexOf(draft.reasoningEffort))
      draft.reasoningEffort = efforts[(idx + dir + efforts.length) % efforts.length] ?? ""
      ctx.rebuildAndRender()
    }
    rows.push({
      kind: "action",
      id: "preset-reasoning",
      label: "Reasoning effort",
      value: draft.reasoningEffort || "Default",
      description: `Model-supported levels: ${efforts.map((v) => v || "Default").join(", ")}.`,
      run: () => cycleEffort(1),
      onLeftRight: cycleEffort,
    })
  }

  if (provider?.codexFastModeSupported) {
    const ultra = codexSupportsUltrafast(provider, draft.model) || Boolean(existingPreset?.codexUltrafastSupported)
    const modes: Array<PresetDraft["codexFastMode"]> = ultra ? [null, false, true, "ultrafast"] : [null, false, true]
    const modeLabel = (val: PresetDraft["codexFastMode"]) =>
      val === null ? "Inherit provider" : val === "ultrafast" ? "Ultrafast" : val ? "Fast" : "Standard"
    const cycleFast = (dir: -1 | 1 = 1) => {
      const idx = Math.max(0, modes.indexOf(draft.codexFastMode))
      draft.codexFastMode = modes[(idx + dir + modes.length) % modes.length] ?? null
      ctx.rebuildAndRender()
    }
    rows.push({
      kind: "action",
      id: "preset-codex-speed",
      label: "Codex speed",
      value: modeLabel(draft.codexFastMode),
      description: "Faster Codex responses with increased usage (or inherit provider default).",
      run: () => cycleFast(1),
      onLeftRight: cycleFast,
    })
  }

  const togglePrimary = () => { draft.makePrimary = !draft.makePrimary; ctx.rebuildAndRender() }
  rows.push({
    kind: "action",
    id: "preset-primary",
    label: "Use as primary model",
    value: draft.makePrimary ? "Yes" : "No",
    tone: draft.makePrimary ? "success" : "muted",
    description: "Place this preset first in the model call order for new chats.",
    run: togglePrimary,
    onLeftRight: togglePrimary,
  })

  const effectiveProvider = draft.provider === "auto" && existingPreset?.model === draft.model
    ? ctx.findProvider(existingPreset.resolvedProvider) : provider
  const supportsOutputLimit = effectiveProvider?.supportsOutputLimit !== false
  const outputSummary = supportsOutputLimit ? `   Max ${draft.maxTokens}` : ""
  rows.push({
    kind: "action",
    id: "preset-advanced-toggle",
    label: draft.showAdvanced ? "▾ Advanced options" : "▸ Advanced options",
    value: `Context ${formatContextWindow(draft.contextWindowTokens)}${outputSummary}   Temp ${draft.temperature}`,
    tone: "muted",
    description: "Context window, temperature, API protocol, and request overrides.",
    run: () => { draft.showAdvanced = !draft.showAdvanced; ctx.rebuildAndRender() },
  })

  if (draft.showAdvanced) {
    if (provider && provider.requestApis.length > 1) {
      const cycleApi = () => { draft.api = cycleModelApi(provider.requestApis, draft.api); ctx.rebuildAndRender() }
      rows.push({
        kind: "action",
        id: "preset-api",
        label: "Model API protocol",
        value: formatApiLabel(draft.api?.preferred_api ?? null),
        description: `Override automatic API routing (${provider.requestApis.join(", ")}).`,
        run: cycleApi,
        onLeftRight: cycleApi,
      })
    }
    rows.push(
      {
        kind: "action",
        id: "preset-context",
        label: "Context window",
        value: `${formatContextWindow(draft.contextWindowTokens)} (${draft.contextWindowTokens})`,
        description: "Enter tokens as a number or shorthand like 128k, 200k, or 1m.",
        run: () => ctx.openTextInput({
          label: "Context window tokens",
          hint: "Examples: 128k, 200k, 1m, 262144   Enter apply   Esc cancel",
          secret: false,
          initialValue: formatContextWindow(draft.contextWindowTokens),
          onSubmit: (val) => {
            const parsed = parseContextWindow(val)
            if (parsed === null) return "Enter a positive token count (e.g. 200k or 1m)."
            draft.contextWindowTokens = parsed
            draft.contextTouched = true
            return null
          },
        }),
      },
    )
    if (supportsOutputLimit) rows.push(
      {
        kind: "action",
        id: "preset-max-tokens",
        label: "Max output tokens",
        value: String(draft.maxTokens),
        description: "Maximum tokens generated per model response.",
        run: () => ctx.openTextInput({
          label: "Max output tokens",
          hint: "auto or a token limit like 32k   Enter apply   Esc cancel",
          secret: false,
          initialValue: String(draft.maxTokens),
          onSubmit: (val) => {
            const parsed = val.trim().toLowerCase() === "auto" ? "auto" : parseContextWindow(val)
            if (parsed === null) return "Enter auto or a positive integer."
            draft.maxTokens = parsed
            draft.maxTokensTouched = true
            return null
          },
        }),
      },
    )
    rows.push(
      {
        kind: "action",
        id: "preset-temp",
        label: "Temperature",
        value: String(draft.temperature),
        description: "Sampling temperature between 0 (deterministic) and 2 (creative).",
        run: () => ctx.openTextInput({
          label: "Temperature (0–2)",
          hint: "Enter a number between 0 and 2   Enter apply   Esc cancel",
          secret: false,
          initialValue: String(draft.temperature),
          onSubmit: (val) => {
            const parsed = Number(val.trim())
            if (!val.trim() || !Number.isFinite(parsed) || parsed < 0 || parsed > 2) {
              return "Temperature must be a number between 0 and 2."
            }
            draft.temperature = parsed
            return null
          },
        }),
      },
      ctx.jsonDraftRow("preset-headers", "Extra headers (JSON)", draft.extraHeaders, (val) => { draft.extraHeaders = val }),
      ctx.jsonDraftRow("preset-query", "Extra query params (JSON)", draft.extraQuery, (val) => { draft.extraQuery = val }),
      ctx.jsonDraftRow("preset-body", "Extra body fields (JSON)", draft.extraBody, (val) => { draft.extraBody = val }),
    )
  }

  rows.push({ kind: "divider", label: "Save" })
  rows.push({
    kind: "action",
    id: "preset-save",
    label: draft.makePrimary ? "Save preset and use as primary" : "Save preset",
    value: "Ctrl+S",
    tone: "accent",
    description: "Persist this preset live without restarting the gateway.",
    run: () => void ctx.saveCurrentPreset(),
  })

  if (!draft.creating && draft.originalName && settings.modelCallOrder[0] !== draft.originalName) {
    rows.push({
      kind: "action",
      id: "preset-delete",
      label: "Delete this preset",
      value: "Keeps provider credentials",
      tone: "error",
      description: "Remove this preset from configuration and fallback order.",
      run: () => {
        const key = `delete-preset:${draft.originalName}`
        if (ctx.confirmActionKey !== key) {
          ctx.confirmActionKey = key
          ctx.setFeedback(`Press Enter again to delete "${draft.originalName}".`, "warning")
          ctx.renderAll()
          return
        }
        ctx.confirmActionKey = null
        void ctx.deletePreset(draft.originalName!, true)
      },
    })
  }

  if (draft.creating) {
    const sameProvider = settings.modelPresets.filter((p) => !p.isDefault && p.provider === draft.provider)
    if (sameProvider.length > 0) {
      rows.push({ kind: "divider", label: `Existing ${provider?.label ?? draft.provider} presets` })
      for (const preset of sameProvider.slice(0, 4)) {
        rows.push({
          kind: "action",
          id: `preset-edit-existing:${preset.name}`,
          label: `Edit preset   ${preset.name}`,
          value: preset.model,
          tone: "muted",
          description: "Load this existing preset for editing instead of creating a new one.",
          run: () => {
            ctx.presetDraft = presetDraftFromExisting(settings, preset)
            ctx.selectedModelInfo = null
            ctx.resetSelection()
            ctx.rebuildAndRender()
          },
        })
      }
    }
  }

  rows.push({
    kind: "action",
    id: "preset-back",
    label: "← Back",
    description: "Discard unsaved preset edits and go back.",
    run: () => ctx.handleEscape(),
  })
  return rows
}

export function buildSetupModelRows(ctx: ConfigPageController): ConfigRow[] {
  const draft = ctx.presetDraft
  if (!draft) return []
  const provider = ctx.findProvider(draft.provider)
  const rows: ConfigRow[] = []
  const query = ctx.modelQuery.trim().toLowerCase()
  const deferred = Boolean(provider && !provider.isLocal && DEFERRED_MODEL_LIST_PROVIDERS.has(provider.name))

  if (ctx.modelCatalogLoading) {
    rows.push({
      kind: "action",
      id: "model-loading",
      label: `Loading models from ${provider?.label ?? draft.provider}…`,
      value: "Esc back",
      tone: "muted",
      description: "Fetching the live model catalog from the gateway.",
      run: () => {},
    })
  } else if (deferred && query.length < 2 && !ctx.modelCatalog) {
    rows.push({
      kind: "action",
      id: "model-deferred-hint",
      label: `Type at least 2 characters to search ${provider?.label ?? draft.provider} models`,
      value: "Or enter ID below",
      tone: "muted",
      description: "This gateway lists hundreds of models; type to search or load all models.",
      run: () => void ctx.loadModelsForProvider(draft.provider, false),
    })
  } else if (ctx.modelCatalog) {
    const models = ctx.modelCatalog.models.filter((item) => {
      if (!query) return true
      return `${item.id} ${item.label ?? ""} ${item.description ?? ""} ${item.ownedBy ?? ""}`.toLowerCase().includes(query)
    })
    const total = models.length
    const maxOffset = Math.max(0, Math.floor(Math.max(0, total - 1) / PAGE_SIZE) * PAGE_SIZE)
    if (ctx.modelOffset > maxOffset) ctx.modelOffset = maxOffset
    const slice = models.slice(ctx.modelOffset, ctx.modelOffset + PAGE_SIZE)

    if (slice.length === 0) {
      rows.push({
        kind: "action",
        id: "model-empty",
        label: ctx.modelCatalog.message || "No matching models found",
        value: query ? `Use "${ctx.modelQuery.trim()}"` : "Enter ID manually",
        tone: ctx.modelCatalog.status === "auth_error" ? "error" : "muted",
        description: query
          ? `Press Enter to use "${ctx.modelQuery.trim()}" as a custom model ID.`
          : "Enter any model ID manually below.",
        run: () => {
          if (query) ctx.chooseModel(ctx.modelQuery.trim(), null)
          else ctx.openManualModelInput()
        },
      })
    } else {
      for (const model of slice) {
        const metaParts = [
          model.label && model.label !== model.id ? model.id : null,
          model.contextWindow ? formatContextWindow(model.contextWindow) : null,
          model.reasoningEfforts.length ? "reasoning" : null,
        ].filter(Boolean)
        rows.push({
          kind: "action",
          id: `pick-model:${model.id}`,
          label: model.label ?? model.id,
          value: metaParts.join("   ") || (model.ownedBy ?? ""),
          tone: model.id === draft.model ? "success" : "default",
          description: model.description || `Select model ${model.id}.`,
          run: () => ctx.chooseModel(model.id, model),
        })
      }
      if (ctx.modelOffset > 0) {
        rows.push({
          kind: "action",
          id: "model-prev",
          label: "Previous results",
          value: `${ctx.modelOffset - PAGE_SIZE + 1}–${ctx.modelOffset} of ${total}`,
          tone: "muted",
          description: "Show the previous page of models.",
          run: () => { ctx.modelOffset = Math.max(0, ctx.modelOffset - PAGE_SIZE); ctx.resetSelection(); ctx.rebuildAndRender() },
        })
      }
      if (ctx.modelOffset + PAGE_SIZE < total) {
        rows.push({
          kind: "action",
          id: "model-next",
          label: "More results",
          value: `${Math.min(total, ctx.modelOffset + PAGE_SIZE)} / ${total}`,
          tone: "muted",
          description: "Show the next page of models.",
          run: () => { ctx.modelOffset += PAGE_SIZE; ctx.resetSelection(); ctx.rebuildAndRender() },
        })
      }
    }
  }

  rows.push({ kind: "divider", label: "Manual & refresh" })
  rows.push({
    kind: "action",
    id: "model-manual",
    label: "Enter a model ID manually",
    value: ctx.modelQuery.trim() || draft.model || "Type any model ID",
    tone: "accent",
    description: "Specify any custom model identifier directly.",
    run: () => ctx.openManualModelInput(),
  })
  rows.push({
    kind: "action",
    id: "model-reload",
    label: "Reload model list",
    description: "Fetch a fresh model list from the provider.",
    run: () => void ctx.loadModelsForProvider(draft.provider, true),
  })
  rows.push({
    kind: "action",
    id: "model-back",
    label: "← Back to preset",
    description: "Return to the preset configuration.",
    run: () => ctx.navigate("setup-preset"),
  })
  return rows
}

export function buildSetupDoneRows(ctx: ConfigPageController): ConfigRow[] {
  const presetName = ctx.savedPresetName
  return [
    {
      kind: "action",
      id: "done-probe",
      label: "Send a test message",
      value: ctx.probeNotice ? ctx.probeNotice.text : "256-token probe   no tools or fallbacks",
      tone: ctx.probeNotice ? (ctx.probeNotice.ok ? "success" : "error") : "accent",
      description: "Send one short hello using your saved preset and generation settings (provider charges may apply).",
      run: () => void ctx.runPresetProbe(presetName),
    },
    {
      kind: "action",
      id: "done-chat",
      label: ctx.savedPresetIsPrimary ? "Start a new chat" : "Return to chat",
      value: ctx.savedPresetIsPrimary ? `Using "${presetName}"` : "Keep current session",
      tone: "success",
      description: ctx.savedPresetIsPrimary
        ? "Close configuration and start a fresh chat using your new primary preset."
        : "Close configuration and return to your current chat.",
      run: () => {
        ctx.close()
        if (ctx.savedPresetIsPrimary) ctx.startNewChat()
      },
    },
    {
      kind: "action",
      id: "done-models",
      label: "Manage models & fallbacks",
      description: "Add fallback presets, reorder priority, or adjust model parameters.",
      run: () => ctx.navigate("models"),
    },
    {
      kind: "action",
      id: "done-change-provider",
      label: "Change connection",
      description: "Return to provider credentials if the test failed or needs another key.",
      run: () => {
        const preset = ctx.settings?.modelPresets.find((p) => !p.isDefault && p.name === presetName)
        const providerName = preset?.provider ?? ctx.activeProviderName
        if (providerName) ctx.openProviderConnect(providerName, { fromQuickStart: true, returnPage: "home" })
      },
    },
    {
      kind: "action",
      id: "done-home",
      label: "← Configuration",
      description: "Return to Configuration overview.",
      run: () => ctx.navigate("home"),
    },
  ]
}
