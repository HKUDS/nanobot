import { describe, expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"

import {
  decodeSettingsPayload,
  type ChannelFeatureInfo,
  type ProviderModelsResult,
  type SettingsPayloadSnapshot,
  type SettingsProvider,
} from "../../client"
import { DARK, configEditorTheme } from "../../app/theme"
import { ConfigEditor } from "./config-editor"
import { decodeChannelValidationResult } from "./drafts"
import { configColumns, truncateCell } from "./grid"
import { buildCustomProviderRows, buildSetupConnectRows, buildSetupPresetRows } from "./pages/models-providers"
import {
  decodeOAuthAuthorization,
  filterProviders,
  formatContextWindow,
  oauthStatusFromCatalog,
  parseContextWindow,
  providerRequestToggles,
  providerStatusBadge,
  suggestedPresetName,
} from "./provider-catalog"
import {
  RUNTIME_FIELDS,
  RUNTIME_GROUPS,
  decodeSandboxCheck,
  formatRuntimeFieldValue,
  isRuntimeFieldVisible,
  parseRuntimeFieldInput,
  sandboxCheckNotice,
} from "./runtime-fields"
import type { ConfigEditorOptions } from "./types"

const customApis = ["responses", "anthropic_messages", "chat_completions"]

function rawSettingsFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agent: {
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      resolved_provider: "anthropic",
      model_preset: "sonnet",
      max_tokens: 8192,
      context_window_tokens: 200_000,
      temperature: 0.1,
      supports_images: true,
      reasoning_effort: null,
      timezone: "UTC",
      tool_hint_max_length: 40,
    },
    providers: [
      {
        name: "openai_codex",
        label: "OpenAI Codex",
        is_custom: false,
        configured: true,
        auth_type: "oauth",
        is_local: false,
        api_key_required: false,
        api_base_required: false,
        api_key_hint: null,
        api_base: null,
        default_api_base: null,
        model_selectable: true,
        model_catalog: "hybrid",
        request_apis: ["responses"],
        adapter_request_apis: ["responses"],
        api: null,
        provider_api_configurable: false,
        codex_fast_mode_supported: true,
        supports_output_limit: false,
        codex_ultrafast_models: ["gpt-5.3-codex-spark"],
        advanced_fields: ["extra_body", "use_proxy"],
        extra_headers: null,
        extra_body: null,
        extra_query: null,
        thinking_style: null,
        region: null,
        profile: null,
        use_proxy: false,
        oauth_account: "user@example.com",
        oauth_expires_at: Date.now() + 3600_000,
        oauth_login_supported: true,
      },
      {
        name: "github_copilot",
        label: "GitHub Copilot",
        is_custom: false,
        configured: false,
        auth_type: "oauth",
        is_local: false,
        api_key_required: false,
        api_base_required: false,
        api_key_hint: null,
        api_base: null,
        default_api_base: null,
        model_selectable: true,
        model_catalog: "hybrid",
        request_apis: ["chat_completions", "responses"],
        adapter_request_apis: ["chat_completions", "responses"],
        api: null,
        provider_api_configurable: false,
        codex_fast_mode_supported: false,
        advanced_fields: [],
        extra_headers: null,
        extra_body: null,
        extra_query: null,
        thinking_style: null,
        region: null,
        profile: null,
        use_proxy: false,
        oauth_account: null,
        oauth_expires_at: null,
        oauth_login_supported: true,
      },
      {
        name: "xai_grok",
        label: "xAI Grok",
        is_custom: false,
        configured: true,
        auth_type: "oauth",
        is_local: false,
        api_key_required: false,
        api_base_required: false,
        api_key_hint: null,
        api_base: null,
        default_api_base: null,
        model_selectable: true,
        model_catalog: "hybrid",
        request_apis: ["responses"],
        adapter_request_apis: ["responses"],
        api: null,
        provider_api_configurable: false,
        codex_fast_mode_supported: false,
        advanced_fields: ["extra_body", "use_proxy"],
        extra_headers: null,
        extra_body: null,
        extra_query: null,
        thinking_style: null,
        region: null,
        profile: null,
        use_proxy: false,
        oauth_account: "grok-user",
        oauth_expires_at: Date.now() + 3600_000,
        oauth_login_supported: true,
      },
      {
        name: "openai",
        label: "OpenAI",
        is_custom: false,
        configured: false,
        auth_type: "api_key",
        is_local: false,
        api_key_required: true,
        api_base_required: false,
        api_key_hint: null,
        api_base: null,
        default_api_base: "https://api.openai.com/v1",
        model_selectable: true,
        model_catalog: "official",
        request_apis: ["chat_completions", "responses"],
        adapter_request_apis: ["chat_completions", "responses"],
        api: null,
        provider_api_configurable: true,
        codex_fast_mode_supported: false,
        advanced_fields: ["extra_headers", "extra_body", "extra_query", "use_proxy"],
        extra_headers: null,
        extra_body: null,
        extra_query: null,
        thinking_style: null,
        region: null,
        profile: null,
        use_proxy: false,
      },
      {
        name: "anthropic",
        label: "Anthropic",
        is_custom: false,
        configured: true,
        auth_type: "api_key",
        is_local: false,
        api_key_required: true,
        api_base_required: false,
        api_key_hint: "sk-a••••1234",
        api_base: null,
        default_api_base: "https://api.anthropic.com",
        model_selectable: true,
        model_catalog: "official",
        request_apis: ["messages"],
        adapter_request_apis: ["messages"],
        api: null,
        provider_api_configurable: false,
        codex_fast_mode_supported: false,
        advanced_fields: ["extra_headers", "extra_body", "extra_query", "use_proxy"],
        extra_headers: null,
        extra_body: null,
        extra_query: null,
        thinking_style: null,
        region: null,
        profile: null,
        use_proxy: false,
      },
      {
        name: "ollama",
        label: "Ollama",
        is_custom: false,
        configured: false,
        auth_type: "api_key",
        is_local: true,
        api_key_required: false,
        api_base_required: false,
        api_key_hint: null,
        api_base: null,
        default_api_base: "http://localhost:11434/v1",
        model_selectable: true,
        model_catalog: "local",
        request_apis: ["chat_completions"],
        adapter_request_apis: ["chat_completions"],
        api: null,
        provider_api_configurable: false,
        codex_fast_mode_supported: false,
        advanced_fields: ["extra_headers", "extra_body", "extra_query", "use_proxy"],
        extra_headers: null,
        extra_body: null,
        extra_query: null,
        thinking_style: null,
        region: null,
        profile: null,
        use_proxy: false,
      },
      { name: "custom", adapter_request_apis: customApis },
    ],
    model_presets: [
      {
        name: "default",
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        resolved_provider: "anthropic",
        active: false,
        is_default: true,
        max_tokens: 8192,
        context_window_tokens: 200_000,
        temperature: 0.1,
        supports_images: true,
        reasoning_effort: null,
        reasoning_effort_values: ["", "low", "medium", "high"],
      },
      {
        name: "sonnet",
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        resolved_provider: "anthropic",
        active: true,
        is_default: false,
        max_tokens: 8192,
        context_window_tokens: 200_000,
        temperature: 0.1,
        supports_images: true,
        reasoning_effort: "medium",
        reasoning_effort_values: ["", "low", "medium", "high"],
      },
      {
        name: "backup",
        model: "gpt-5-mini",
        provider: "openai_codex",
        resolved_provider: "openai_codex",
        active: false,
        is_default: false,
        max_tokens: 4096,
        context_window_tokens: 128_000,
        temperature: 0.2,
        supports_images: true,
        reasoning_effort: "low",
        reasoning_effort_values: ["", "low", "medium", "high"],
      },
    ],
    model_call_order: ["sonnet", "backup"],
    model_call_order_editable: true,
    model_configuration_migratable: false,
    model_api_resolution_supported: true,
    provider_api_configuration_supported: true,
    requires_restart: false,
    restart_required_sections: [],
    restart_required_reasons: [],
    web_search: {
      provider: "duckduckgo",
      api_key_hint: null,
      base_url: null,
      max_results: 5,
      timeout: 15,
      providers: [
        { name: "duckduckgo", label: "DuckDuckGo", credential: "none" },
        { name: "tavily", label: "Tavily", credential: "api_key" },
        { name: "searxng", label: "SearXNG", credential: "base_url" },
      ],
    },
    web: { enable: true, use_proxy: false, user_agent: null, fetch: { use_jina_reader: false } },
    image_generation: {
      enabled: false,
      provider: "openai",
      provider_configured: false,
      model: "gpt-image-1",
      default_aspect_ratio: "1:1",
      default_image_size: "1K",
      max_images_per_turn: 1,
      save_dir: "generated_images",
      providers: [{ name: "openai", label: "OpenAI", configured: false, models: ["gpt-image-1"], default_model: "gpt-image-1" }],
    },
    transcription: {
      enabled: false,
      provider: "openai",
      provider_configured: false,
      model: "gpt-transcribe",
      language: "",
      providers: [{ name: "openai", label: "OpenAI", configured: false }],
    },
    runtime_config: {
      "tools.restrict_to_workspace": true,
      "tools.exec.enable": true,
      "tools.exec.sandbox": "",
      "network.proxy": null,
      "agents.defaults.timezone_mode": "auto",
      "agents.defaults.timezone": "UTC",
      "agents.defaults.provider_retry_mode": "standard",
      "agents.defaults.max_tool_iterations": 40,
      "agents.defaults.langfuse_enabled": false,
      "agents.defaults.dream.enabled": false,
      "gateway.host": "127.0.0.1",
      "gateway.port": 18790,
      "gateway.restart_mode": "auto",
      "tools.image_generation.save_dir": "generated_images",
    },
    runtime: {
      config_path: "/tmp/config.json",
      workspace_path: "/tmp/ws",
      gateway_host: "127.0.0.1",
      gateway_port: 18790,
    },
    advanced: {
      restrict_to_workspace: true,
      webui_default_access_mode: "restricted",
      webui_allow_local_service_access: false,
      mcp_server_count: 0,
      exec_enabled: true,
      exec_sandbox: null,
    },
    ...overrides,
  }
}

function channelFixture(): ChannelFeatureInfo[] {
  return [{
    name: "telegram",
    displayName: "Telegram",
    enabled: false,
    running: false,
    runtimeError: null,
    configured: false,
    installed: true,
    installSupported: true,
    restartPending: false,
    settingsVisible: true,
    alwaysEnabled: false,
    dependencies: [],
    configValues: {},
    configuredFields: [],
    setupFields: [
      { key: "channels.telegram.token", field: "token", kind: "secret", choices: [], required: true, defaultValue: null },
    ],
    verifiesConnection: true,
    officialUrl: "https://core.telegram.org/bots",
  }]
}

async function mountEditor(overrides: Partial<ConfigEditorOptions> = {}, initial = rawSettingsFixture()) {
  const setup = await createTestRenderer({ width: 92, height: 28 })
  const mutations: Array<{ action: string; payload: Record<string, unknown> }> = []
  const providerModelCalls: Array<{ provider: string; refresh: boolean }> = []
  let currentRaw = initial
  const openedUrls: string[] = []
  const copied: string[] = []
  const updatedSettings: SettingsPayloadSnapshot[] = []

  const editor = new ConfigEditor(setup.renderer, configEditorTheme(DARK), {
    apiUrl: () => "http://127.0.0.1:18790",
    loadSettings: async () => decodeSettingsPayload(structuredClone(currentRaw)),
    loadProviderModels: async (provider, refresh = false): Promise<ProviderModelsResult> => {
      providerModelCalls.push({ provider, refresh })
      if (provider === "xai_grok") {
        return {
          status: "available",
          source: "fallback",
          errorKind: "auth_required",
          models: [],
          message: "OAuth session expired.",
        }
      }
      return {
        status: "available",
        source: "remote",
        errorKind: null,
        models: [
          {
            id: `${provider}/model-pro`,
            label: "Model Pro",
            description: "Flagship reasoning model",
            ownedBy: provider,
            contextWindow: 256_000,
            maxOutputTokens: 4096,
            inputModalities: ["text", "image"],
            reasoningEfforts: ["low", "medium", "high"],
            defaultReasoningEffort: "medium",
          },
        ],
        message: null,
      }
    },
    loadChannels: async () => channelFixture(),
    requestMutation: async <T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> => {
      mutations.push({ action, payload })
      if (action === "settings.provider.test") {
        return { ok: true, verification: payload.api_key ? "reachable" : null, model_count: 12, message: "Connected." } as T
      }
      if (action === "settings.provider.update") {
        const providers = (currentRaw.providers as Array<Record<string, unknown>>).map((p) =>
          p.name === payload.provider
            ? { ...p, configured: true, api_base: payload.api_base ?? p.api_base, api_key_hint: payload.api_key ? "sk-t••••9999" : p.api_key_hint }
            : p,
        )
        currentRaw = { ...currentRaw, providers }
        return structuredClone(currentRaw) as T
      }
      if (action === "settings.provider.create") {
        const createdKey = "custom-my-gw"
        const providers = [
          ...(currentRaw.providers as Array<Record<string, unknown>>),
          {
            ...(currentRaw.providers as Array<Record<string, unknown>>).find((p) => p.name === "openai")!,
            name: createdKey,
            label: String(payload.name),
            is_custom: true,
            configured: true,
            api_base: payload.api_base,
          },
        ]
        currentRaw = { ...currentRaw, providers }
        return { ...structuredClone(currentRaw), created_provider: createdKey } as T
      }
      if (action === "settings.model_configuration.create") {
        const name = String(payload.name)
        const presets = [
          ...(currentRaw.model_presets as Array<Record<string, unknown>>),
          {
            name,
            model: payload.model,
            provider: payload.provider,
            resolved_provider: payload.provider,
            active: false,
            is_default: false,
            max_tokens: payload.max_tokens,
            context_window_tokens: payload.context_window_tokens,
            temperature: payload.temperature,
            supports_images: payload.supports_images !== false,
            reasoning_effort: payload.reasoning_effort || null,
            reasoning_effort_values: ["", "low", "medium", "high"],
          },
        ]
        const order = [...(currentRaw.model_call_order as string[]), name]
        currentRaw = { ...currentRaw, model_presets: presets, model_call_order: order }
        return { ...structuredClone(currentRaw), created_model_preset: name } as T
      }
      if (action === "settings.model_call_order.update") {
        const order = JSON.parse(String(payload.order)) as string[]
        currentRaw = { ...currentRaw, model_call_order: order }
        return structuredClone(currentRaw) as T
      }
      if (action === "settings.model.probe") {
        return { status: "ok", message: "Hello there!", elapsed_seconds: 0.7 } as T
      }
      if (action === "settings.channel.validate") {
        return {
          name: String(payload.name ?? "telegram"),
          status: "connected",
          checks: [
            { id: "field:token", label: "Token", status: "pass", message: "Configured." },
            { id: "get_me", label: "Bot identity", status: "pass", message: "Telegram accepted the bot token." },
          ],
          identity: { name: "demo_bot", account: "12345" },
          missing_fields: [],
          can_enable: true,
          requires_restart: false,
          checked_at: "2026-12-17T00:00:00+00:00",
          message: "Connection verified.",
        } as T
      }
      if (action === "settings.channel.configure") {
        return { name: payload.name, saved: true } as T
      }
      if (action === "settings.provider.test") {
        return { provider: payload.provider, status: "ok", ok: true, model_count: 12, message: "Connected" } as T
      }
      if (action === "settings.web_search.update") {
        currentRaw = {
          ...currentRaw,
          web_search: {
            ...(currentRaw.web_search as Record<string, unknown>),
            provider: payload.provider,
            ...(payload.api_key ? { api_key_hint: "tvly••••9999" } : {}),
            ...(payload.base_url ? { base_url: payload.base_url } : {}),
          },
        }
        return structuredClone(currentRaw) as T
      }
      if (action === "settings.sandbox.check") {
        return {
          sandbox: {
            state: "passed",
            reason: "",
            launcher: "/usr/bin/bwrap",
            revision: "rev-bwrap-1",
            supported_backend: "bwrap",
          },
        } as T
      }
      if (action === "settings.runtime_config.update") {
        const values = payload.values as Record<string, unknown>
        currentRaw = {
          ...currentRaw,
          runtime_config: { ...(currentRaw.runtime_config as Record<string, unknown>), ...values },
        }
        return structuredClone(currentRaw) as T
      }
      return structuredClone(currentRaw) as T
    },
    openUrl: (url) => { openedUrls.push(url); return true },
    copyText: (text) => { copied.push(text) },
    onSettingsUpdated: (s) => updatedSettings.push(s),
    ...overrides,
  })
  setup.renderer.root.add(editor.root)
  editor.resize(92)
  setup.renderer.keyInput.on("keypress", (key) => {
    if (editor.visible) editor.handleKey(key)
  })
  return { setup, editor, mutations, providerModelCalls, openedUrls, copied, updatedSettings }
}

async function flush(setup: Awaited<ReturnType<typeof createTestRenderer>>, ms = 25) {
  await Bun.sleep(ms)
  await setup.renderOnce()
}

async function waitForFrame(
  setup: Awaited<ReturnType<typeof createTestRenderer>>,
  predicate: (frame: string) => boolean,
  label = "frame condition",
  timeout = 1_000,
): Promise<string> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    if (predicate(frame)) return frame
    await Bun.sleep(10)
  }
  await setup.renderOnce()
  const last = setup.captureCharFrame()
  throw new Error(`Timed out waiting for ${label}. Last frame:\n${last}`)
}

describe("ConfigEditor WebUI-parity flows", () => {
  test("renders first-frame waiting state, WebUI-native OAuth catalog checks, and Models call-order shortcuts", async () => {
    const { setup, editor, mutations, providerModelCalls } = await mountEditor()
    try {
      editor.showWaitingForGateway()
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain("Configuration   Quick start")
      expect(setup.captureCharFrame()).toContain("Starting local gateway")

      await editor.open(false)
      await flush(setup)
      const home = setup.captureCharFrame()
      expect(home).toContain("Continue chatting")
      expect(home).toContain("Models & presets")
      expect(home).toContain("Channels")
      expect(home).toContain("Capabilities")
      expect(home).toContain("Runtime & security")

      const checks = providerModelCalls.filter((call) => call.refresh)
      expect(checks.map((c) => c.provider).sort()).toEqual(["openai_codex", "xai_grok"])

      setup.mockInput.pressArrow("down")
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      const providersFrame = await waitForFrame(
        setup,
        (frame) => frame.includes("Configuration   Providers")
          && frame.includes("Available")
          && frame.includes("Sign in again"),
        "providers with live OAuth status",
      )
      expect(providersFrame).toContain("OpenAI Codex")
      expect(providersFrame).toContain("xAI Grok")
      setup.mockInput.pressEscape()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Overview"))

      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await flush(setup)
      setup.resize(80, 24)
      editor.resize(80, 24)
      await flush(setup)
      const modelsFrame = setup.captureCharFrame()
      expect(modelsFrame).toContain("esc back")
      expect(modelsFrame).toContain("1. Primary   sonnet")
      expect(modelsFrame).toContain("2. Fallback   backup")

      setup.mockInput.pressArrow("down")
      setup.mockInput.pressArrow("down")
      await setup.mockInput.typeText("p")
      await flush(setup)
      expect(mutations.some((m) => m.action === "settings.model_call_order.update")).toBe(true)
      expect(setup.captureCharFrame()).toContain("1. Primary   backup")

      await setup.mockInput.typeText("t")
      await flush(setup)
      expect(mutations.some((m) => m.action === "settings.model.probe")).toBe(true)
      expect(setup.captureCharFrame()).toContain("Hello there!")

      for (const name of ["backup", "sonnet"]) {
        editor.openEditPreset(editor.settings!.modelPresets.find((p) => p.name === name)!, "models")
        editor.presetDraft!.showAdvanced = true
        const rows = buildSetupPresetRows(editor)
        expect(rows.some((r) => r.kind === "action" && r.id === "preset-max-tokens")).toBe(name === "sonnet")
      }
    } finally {
      editor.destroy()
      setup.renderer.destroy()
    }
  })

  test("Quick Start checks the chosen region and warns when the key is unverified", async () => {
    const provider = {
      name: "minimax", label: "MiniMax", connection_test_supported: true,
      default_api_base: "https://api.minimax.io/v1",
      endpoint_presets: { require_selection: true, choices: [
        { region: "global", api_base: "https://api.minimax.io/v1" },
        { region: "cn", api_base: "https://api.minimax.cn/v1" },
      ] },
    }
    const { setup, editor, mutations } = await mountEditor({}, rawSettingsFixture({ providers: [provider] }))
    try {
      await editor.open(true)
      editor.openProviderConnect(provider.name, { fromQuickStart: true, returnPage: "setup-provider" })
      await flush(setup)
      expect(setup.captureCharFrame()).toContain("Choose an endpoint")
      expect(setup.captureCharFrame()).not.toContain("api.minimax.io")

      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await setup.mockInput.typeText("regional-test-key")
      setup.mockInput.pressEnter()
      await flush(setup)
      const testConnection = () => editor.runProviderConnectionTest(editor.findProvider(provider.name)!, editor.providerDraft!)
      await testConnection()
      await editor.saveCurrentProvider()
      expect(mutations).toHaveLength(0)

      setup.mockInput.pressArrow("up")
      setup.mockInput.pressArrow("left")
      await flush(setup)
      expect(setup.captureCharFrame()).toContain("Mainland China")
      expect(setup.captureCharFrame()).not.toContain("regional-test-key")
      const pending = testConnection()
      setup.mockInput.pressArrow("right")
      await pending
      expect(editor.providerTestNotice).toBeNull()

      setup.mockInput.pressArrow("left")
      await testConnection()
      await flush(setup)
      expect(setup.captureCharFrame()).toContain("key unverified")
      expect(setup.captureCharFrame()).not.toContain("Connected")
      setup.mockInput.pressKey("s", { ctrl: true })
      await flush(setup)
      expect(mutations.map((m) => m.action)).toEqual([
        "settings.provider.test", "settings.provider.test", "settings.provider.update",
      ])
      for (const { payload } of mutations) {
        expect(payload).toMatchObject({ provider: "minimax", api_base: "https://api.minimax.cn/v1", api_key: "regional-test-key" })
      }
    } finally {
      editor.destroy()
      setup.renderer.destroy()
    }
  })

  test("editing either provider form invalidates completed and pending connection tests", async () => {
    const { setup, editor } = await mountEditor()
    try {
      await editor.open(false)
      const context = { fromQuickStart: false, returnPage: "models" } as const
      for (const custom of [false, true]) {
        if (custom) editor.openCustomProviderForm(context)
        else editor.openProviderConnect("openai", context)
        const draft = editor.providerDraft!
        draft.apiBase = "https://gw.example.com/v1"
        draft.showAdvanced = true
        const probe = () => editor.runProviderConnectionTest(custom ? null : editor.findProvider("openai")!, draft)
        const edit = (field: string) => {
          const rows = custom ? buildCustomProviderRows(editor) : buildSetupConnectRows(editor)
          const id = `${custom ? "custom" : "connect"}-${field}`
          const row = rows.find((r) => r.kind === "action" && r.id === id)
          if (row?.kind !== "action") throw new Error(`missing row ${id}`)
          row.run()
        }
        const pending = probe()
        edit("api")
        await pending
        expect(editor.providerTestNotice).toBeNull()
        const fields = ["proxy", "headers", "query"]
        if (!custom) fields.push("opt:openai_search")
        for (const field of fields) {
          await probe()
          expect(editor.providerTestNotice).not.toBeNull()
          edit(field)
          if (field === "headers" || field === "query") {
            await setup.mockInput.typeText('{"X-Test":"1"}')
            setup.mockInput.pressEnter()
          }
          expect(editor.providerTestNotice).toBeNull()
        }
      }
    } finally {
      editor.destroy()
      setup.renderer.destroy()
    }
  })

  test("local provider persists default API base, auto-fills model metadata, and probes preset", async () => {
    const { setup, editor, mutations } = await mountEditor()
    try {
      await editor.open(true)
      await flush(setup)

      for (let i = 0; i < 5; i += 1) setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await flush(setup)
      expect(setup.captureCharFrame()).toContain("Ollama")

      setup.mockInput.pressEnter()
      await flush(setup)
      expect(setup.captureCharFrame()).toContain("http://localhost:11434/v1")

      setup.mockInput.pressKey("s", { ctrl: true })
      await flush(setup)
      const saveProvider = mutations.find((m) => m.action === "settings.provider.update")
      expect(saveProvider?.payload.provider).toBe("ollama")
      expect(saveProvider?.payload.api_base).toBe("http://localhost:11434/v1")

      setup.mockInput.pressArrow("down")
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await flush(setup)
      expect(setup.captureCharFrame()).toContain("Model Pro")
      expect(setup.captureCharFrame()).toContain("256k")

      setup.mockInput.pressEnter()
      await flush(setup)
      const presetFrame = setup.captureCharFrame()
      expect(presetFrame).toContain("model-pro")
      expect(presetFrame).toContain("256k")
      expect(presetFrame).toContain("4096")

      setup.mockInput.pressKey("s", { ctrl: true })
      await flush(setup)
      const created = mutations.find((m) => m.action === "settings.model_configuration.create")
      expect(created?.payload.name).toBe("model-pro")
      expect(created?.payload.context_window_tokens).toBe(256_000)
      expect(created?.payload.max_tokens).toBe(4096)
      expect(setup.captureCharFrame()).toContain("4/4 Test & chat")

      setup.mockInput.pressEnter()
      await flush(setup)
      expect(setup.captureCharFrame()).toContain("Reply (0.7s): Hello there!")
    } finally {
      editor.destroy()
      setup.renderer.destroy()
    }
  })

  test("OAuth Copilot device code flow opens browser, copies code, and cancels cleanly on Esc", async () => {
    const { setup, editor, mutations, openedUrls, copied } = await mountEditor({
      requestMutation: async <T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> => {
        mutations.push({ action, payload })
        if (action === "settings.provider.oauth_login") {
          return {
            status: "authorization_required",
            provider: "github_copilot",
            flow_id: "flow-copilot-1",
            authorization_url: "https://github.com/login/device",
            user_code: "WXYZ-1234",
            expires_in: 900,
            completion_input: "device_code",
          } as T
        }
        if (action === "settings.provider.oauth_complete") {
          return (payload.cancel ? { status: "cancelled" } : { status: "pending" }) as T
        }
        return rawSettingsFixture() as T
      },
    })
    try {
      await editor.open(true)
      await flush(setup)
      for (let i = 0; i < 3; i += 1) setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await flush(setup)
      await setup.mockInput.typeText("copilot")
      await flush(setup)
      expect(setup.captureCharFrame()).toContain("GitHub Copilot")

      setup.mockInput.pressEnter()
      await flush(setup)
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await flush(setup)
      expect(openedUrls).toEqual(["https://github.com/login/device"])
      expect(setup.captureCharFrame()).toContain("WXYZ-1234")

      setup.mockInput.pressEnter()
      await flush(setup)
      expect(copied).toEqual(["WXYZ-1234"])

      setup.mockInput.pressEscape()
      await waitForFrame(setup, (frame) => frame.includes("Sign-in cancelled"))
      expect(mutations.some((m) =>
        m.action === "settings.provider.oauth_complete"
        && m.payload.flow_id === "flow-copilot-1"
        && m.payload.cancel === true,
      )).toBe(true)
    } finally {
      editor.destroy()
      setup.renderer.destroy()
    }
  })

  test("Runtime & security groups and / global search preserve navigation hierarchy and clean footers across resize", async () => {
    const { setup, editor, mutations } = await mountEditor()
    try {
      await editor.open(false)
      await flush(setup)
      await setup.mockInput.typeText("/")
      await flush(setup)
      expect(setup.captureCharFrame()).toContain("Configuration   Search")
      expect(setup.captureCharFrame()).toContain("type filter")

      await setup.mockInput.typeText("port")
      await flush(setup)
      expect(setup.captureCharFrame()).toContain("Gateway health port")

      setup.mockInput.pressEscape()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Overview"))
      editor.resize(64)
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain("Configuration   Overview")
      expect(setup.captureCharFrame()).toContain("esc back/close")

      for (let i = 0; i < 9; i += 1) setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Runtime & security"), "runtime hub")
      for (let i = 0; i < 11; i += 1) setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Runtime & security   Gateway & storage"), "gateway group")
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await flush(setup)
      for (let i = 0; i < 8; i += 1) setup.mockInput.pressBackspace()
      await setup.mockInput.typeText("19000")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Gateway health port saved"), "runtime port saved")
      expect(mutations.some((m) =>
        m.action === "settings.runtime_config.update"
        && (m.payload.values as Record<string, unknown>)["gateway.port"] === 19000,
      )).toBe(true)
      setup.mockInput.pressEscape()
      await waitForFrame(
        setup,
        (frame) => frame.includes("Configuration   Runtime & security")
          && !frame.includes("Runtime & security   Gateway & storage"),
        "back to runtime hub",
      )
      setup.mockInput.pressEscape()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Overview"), "back to home")
    } finally {
      editor.destroy()
      setup.renderer.destroy()
    }
  })

  test("confirms before discarding dirty drafts on Esc, keeps OAuth callback URLs visible, scrolls by actual viewport height, and destroys removed row nodes", async () => {
    const callbackFlow = {
      status: "authorization_required",
      provider: "openai_codex",
      flow_id: "flow-codex-1",
      authorization_url: "https://auth.openai.com/authorize?state=abc",
      completion_input: "callback_url",
    }
    const { setup, editor, mutations } = await mountEditor({
      requestMutation: async <T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> => {
        mutations.push({ action, payload })
        if (action === "settings.provider.oauth_login") return callbackFlow as T
        if (action === "settings.provider.oauth_complete") {
          return (payload.cancel ? { status: "cancelled" } : { status: "pending" }) as T
        }
        return structuredClone(rawSettingsFixture()) as T
      },
    })
    try {
      await editor.open(false)
      await flush(setup)

      // 1. Dirty provider draft requires second Esc to discard (clean draft exits immediately)
      editor.openProviderConnect("openai", { fromQuickStart: false, returnPage: "providers" })
      await flush(setup)
      setup.mockInput.pressEscape()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Providers"), "clean provider exits on single Esc")

      editor.openProviderConnect("openai", { fromQuickStart: false, returnPage: "providers" })
      await flush(setup)
      setup.mockInput.pressEnter()
      await flush(setup)
      await setup.mockInput.typeText("sk-unsaved-draft")
      setup.mockInput.pressEnter()
      await flush(setup)

      setup.mockInput.pressEscape()
      const warnFrame = await waitForFrame(
        setup,
        (frame) => frame.includes("Unsaved · Esc discard  Ctrl+S save"),
        "dirty provider Esc confirmation",
      )
      expect(warnFrame).toContain("Provider   OpenAI")
      expect(editor.providerDraft?.apiKey).toBe("sk-unsaved-draft")

      setup.mockInput.pressEscape()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Providers"), "second Esc discards dirty provider")
      expect(editor.providerDraft).toBeNull()

      // Dirty custom provider, preset, and channel drafts also guard against accidental Esc
      editor.openCustomProviderForm({ fromQuickStart: false, returnPage: "providers" })
      editor.providerDraft!.displayName = "Unsaved Gateway"
      editor.handleEscape()
      expect(editor.providerDraft?.displayName).toBe("Unsaved Gateway")
      editor.handleEscape()
      expect(editor.providerDraft).toBeNull()

      editor.openEditPreset(editor.settings!.modelPresets.find((p) => p.name === "sonnet")!, "models")
      editor.presetDraft!.temperature = 0.9
      editor.handleEscape()
      expect(editor.presetDraft?.temperature).toBe(0.9)
      editor.handleEscape()
      expect(editor.presetDraft).toBeNull()

      await editor.loadChannels(true)
      editor.openChannelDetail(editor.channels[0]!)
      editor.channelDraft!.values["channels.telegram.token"] = "99999:DRAFT"
      editor.channelDraft!.touched.add("channels.telegram.token")
      editor.handleEscape()
      expect(editor.channelDraft?.values["channels.telegram.token"]).toBe("99999:DRAFT")
      editor.handleEscape()
      expect(editor.channelDraft).toBeNull()

      // 2. OAuth callback_url manual input is NOT masked so users can read/verify/copy it
      editor.openProviderConnect("openai_codex", { fromQuickStart: false, returnPage: "providers" })
      await editor.startOAuthLogin(editor.findProvider("openai_codex")!)
      editor.openOAuthManualInput(editor.oauthFlow!)
      await flush(setup)
      const callbackUrl = "http://localhost:1455/auth/callback?code=visible-code&state=abc"
      await setup.mockInput.typeText(callbackUrl)
      await flush(setup)
      const callbackFrame = setup.captureCharFrame()
      expect(callbackFrame).toContain("http://localhost:1455/auth/callback?code=visible-code")
      expect(callbackFrame).not.toContain("Masked input")
      setup.mockInput.pressEscape()
      editor.cancelOAuthFlow()

      // 3. Dynamic viewport scrolling in a short terminal + destroyRecursively() cleanup on removed row nodes
      setup.resize(80, 16)
      editor.resize(80, 16)
      editor.navigate("home")
      await flush(setup)
      const scroll = (editor as unknown as {
        scroll: { getChildren(): Array<{ isDestroyed: boolean }>; scrollTop: number; viewport: { height: number } }
      }).scroll
      const initialChildren = [...scroll.getChildren()]
      expect(initialChildren.length).toBeGreaterThan(8)
      expect(scroll.viewport.height).toBeLessThan(12)

      for (let i = 0; i < 8; i += 1) setup.mockInput.pressArrow("down")
      await flush(setup)
      expect(scroll.scrollTop).toBeGreaterThan(0)
      expect(initialChildren.every((child) => child.isDestroyed)).toBe(true)
      const selectedRowFrame = setup.captureCharFrame()
      expect(selectedRowFrame).toContain("▸ ")
    } finally {
      editor.destroy()
      setup.renderer.destroy()
    }
  })

  test("custom provider tests connection before create, and channels/capabilities/runtime hubs apply live", async () => {
    const { setup, editor, mutations } = await mountEditor()
    try {
      await editor.open(false)
      await flush(setup)

      for (let i = 0; i < 6; i += 1) setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Add custom provider"))

      setup.mockInput.pressEnter()
      await flush(setup)
      await setup.mockInput.typeText("My Gateway")
      setup.mockInput.pressEnter()
      await flush(setup)

      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await flush(setup)
      await setup.mockInput.typeText("https://gw.example.com/v1")
      setup.mockInput.pressEnter()
      await flush(setup)

      setup.mockInput.pressArrow("down")
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressArrow("right")
      setup.mockInput.pressEnter()
      await flush(setup)
      expect(setup.captureCharFrame()).toMatch(/API protocol +Messages/)

      setup.mockInput.pressArrow("down")
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Connected (12 models available)"))
      const tested = mutations.find((m) =>
        m.action === "settings.provider.test"
        && m.payload.provider === "custom"
        && m.payload.api_base === "https://gw.example.com/v1",
      )?.payload
      expect(tested).toBeDefined()
      expect(JSON.parse(String(tested?.api))).toEqual({ supported_apis: customApis, preferred_api: "anthropic_messages" })
      expect(tested?.extra_headers).toBe("")
      expect(tested?.extra_query).toBe("")

      setup.mockInput.pressArrow("up")
      setup.mockInput.pressArrow("up")
      setup.mockInput.pressArrow("right")
      await flush(setup)
      expect(setup.captureCharFrame()).toMatch(/API protocol +Chat Completions/)
      expect(setup.captureCharFrame()).not.toContain("Connected (12 models available)")

      setup.mockInput.pressKey("s", { ctrl: true })
      await waitForFrame(setup, (frame) => frame.includes("Configure preset"))
      const created = mutations.find((m) => m.action === "settings.provider.create")!.payload
      expect(created.name).toBe("My Gateway")
      expect(JSON.parse(String(created.api))).toEqual({ supported_apis: customApis, preferred_api: "chat_completions" })

      setup.mockInput.pressEscape()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Overview"), "back to home after custom provider")

      for (let i = 0; i < 7; i += 1) setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Telegram"))
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Channels   Telegram"))
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await flush(setup)
      await setup.mockInput.typeText("12345:SECRET")
      setup.mockInput.pressEnter()
      await flush(setup)
      expect(setup.captureCharFrame()).not.toContain("12345:SECRET")
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Connected as demo_bot."))
      setup.mockInput.pressKey("s", { ctrl: true })
      await waitForFrame(setup, (frame) => frame.includes("Telegram saved and enabled"))
      expect(mutations.some((m) => m.action === "settings.channel.configure" && m.payload.name === "telegram")).toBe(true)

      setup.mockInput.pressEscape()
      await waitForFrame(
        setup,
        (frame) => frame.includes("Configuration   Channels") && !frame.includes("Channels   Telegram"),
        "back to channels",
      )
      setup.mockInput.pressEscape()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Overview"), "back to home from channels")
      for (let i = 0; i < 8; i += 1) setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Capabilities"))
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Tavily API key"))
      await setup.mockInput.typeText("tvly-secret-key")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Web search provider: Tavily"))
      expect(setup.captureCharFrame()).not.toContain("tvly-secret-key")
      expect(mutations.some((m) =>
        m.action === "settings.web_search.update"
        && m.payload.provider === "tavily"
        && m.payload.api_key === "tvly-secret-key",
      )).toBe(true)

      setup.mockInput.pressEscape()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Overview"))
      for (let i = 0; i < 9; i += 1) setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Runtime & security"))
      for (let i = 0; i < 3; i += 1) setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Check sandbox readiness"))
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Sandbox check passed (/usr/bin/bwrap)"))
      expect(mutations.some((m) => m.action === "settings.sandbox.check")).toBe(true)
    } finally {
      editor.destroy()
      setup.renderer.destroy()
    }
  })

  test("decodes gateway channel validation payloads and maps missing_fields/checks onto setup field keys", () => {
    const slackFields = [
      { key: "channels.slack.appToken", field: "appToken", kind: "secret", choices: [], required: true, defaultValue: null },
      { key: "channels.slack.botToken", field: "botToken", kind: "secret", choices: [], required: true, defaultValue: null },
      { key: "channels.slack.dm.enabled", field: "dm.enabled", kind: "bool", choices: [], required: false, defaultValue: "true" },
    ]

    expect(decodeChannelValidationResult({
      name: "slack",
      status: "needs_setup",
      checks: [
        { id: "field:appToken", label: "App Token", status: "fail", message: "Required." },
        { id: "field:botToken", label: "Bot Token", status: "pass", message: "Configured." },
      ],
      identity: {},
      missing_fields: ["appToken", "dm.enabled"],
      can_enable: false,
      requires_restart: false,
      message: "Required setup is missing.",
    }, slackFields)).toEqual({
      ok: false,
      message: "Required setup is missing.",
      fieldErrors: {
        "channels.slack.appToken": "Required.",
        "channels.slack.dm.enabled": "Required.",
      },
    })

    expect(decodeChannelValidationResult({
      name: "telegram",
      status: "invalid",
      checks: [
        { id: "field:token", label: "Token", status: "pass", message: "Configured." },
        { id: "token_format", label: "Token format", status: "fail", message: "Telegram tokens look like 123456:ABC..." },
      ],
      identity: {},
      missing_fields: [],
      can_enable: false,
      requires_restart: false,
      message: "Configuration was checked and looks invalid.",
    }, [
      { key: "channels.telegram.token", field: "token", kind: "secret", choices: [], required: true, defaultValue: null },
    ])).toEqual({
      ok: false,
      message: "Telegram tokens look like 123456:ABC...",
      fieldErrors: {},
    })

    expect(decodeChannelValidationResult({
      name: "feishu",
      status: "configured",
      checks: [{ id: "field:appId", label: "App ID", status: "pass", message: "Configured." }],
      identity: { name: "Feishu assistant" },
      missing_fields: [],
      can_enable: true,
      requires_restart: false,
      message: "Configuration is present, but full verification was not possible.",
    }, [])).toEqual({
      ok: true,
      message: "Configuration is present, but full verification was not possible.",
      fieldErrors: {},
    })

    expect(decodeChannelValidationResult({
      ok: true,
      field_errors: { "channels.slack.appToken": "legacy" },
    }, slackFields)).toEqual({
      ok: false,
      message: "Unexpected validation response.",
      fieldErrors: {},
    })
  })

  test("surfaces inline channel missing_fields errors and failing sandbox checks against real gateway payloads", async () => {
    const matrixChannel: ChannelFeatureInfo = {
      name: "matrix",
      displayName: "Matrix",
      enabled: false,
      running: false,
      runtimeError: null,
      configured: false,
      installed: true,
      installSupported: true,
      restartPending: false,
      settingsVisible: true,
      alwaysEnabled: false,
      dependencies: [],
      configValues: { "channels.matrix.homeserver": "https://matrix.org" },
      configuredFields: ["channels.matrix.homeserver"],
      setupFields: [
        { key: "channels.matrix.homeserver", field: "homeserver", kind: "string", choices: [], required: true, defaultValue: "https://matrix.org" },
        { key: "channels.matrix.userId", field: "userId", kind: "string", choices: [], required: true, defaultValue: null },
        { key: "channels.matrix.password", field: "password", kind: "secret", choices: [], required: false, defaultValue: null },
      ],
      verifiesConnection: true,
      officialUrl: "https://matrix.org/ecosystem/clients/",
    }
    const { setup, editor } = await mountEditor({
      loadChannels: async () => [...channelFixture(), matrixChannel],
      requestMutation: async <T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> => {
        if (action === "settings.channel.validate" && payload.name === "telegram") {
          return {
            name: "telegram",
            status: "needs_setup",
            checks: [{ id: "field:token", label: "Token", status: "fail", message: "Required." }],
            identity: {},
            missing_fields: ["token"],
            can_enable: false,
            requires_restart: false,
            message: "Required setup is missing.",
          } as T
        }
        if (action === "settings.channel.validate" && payload.name === "matrix") {
          return {
            name: "matrix",
            status: "needs_setup",
            checks: [
              { id: "field:userId", label: "User Id", status: "fail", message: "Required." },
              { id: "requirement:0", label: "Required setup", status: "fail", message: "Complete one of: Password or Access Token + Device ID." },
            ],
            identity: {},
            missing_fields: ["userId", "password"],
            can_enable: false,
            requires_restart: false,
            message: "Required setup is missing.",
          } as T
        }
        if (action === "settings.sandbox.check") {
          return {
            sandbox: {
              state: "unavailable",
              reason: "probe_failed",
              launcher: "/usr/bin/bwrap",
              revision: "rev-bwrap-fail",
              supported_backend: "bwrap",
            },
          } as T
        }
        return structuredClone(rawSettingsFixture({
          runtime_config: {
            ...(rawSettingsFixture().runtime_config as Record<string, unknown>),
            ...((payload.values as Record<string, unknown> | undefined) ?? {}),
          },
        })) as T
      },
    })
    try {
      await editor.open()
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Overview"))

      for (let i = 0; i < 7; i += 1) setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Telegram"))
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Channels   Telegram"))
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Required setup is missing."))
      expect(editor.channelDraft?.fieldErrors).toEqual({ "channels.telegram.token": "Required." })
      expect(setup.captureCharFrame()).toContain("(Required.)")

      editor.openChannelDetail(matrixChannel)
      await editor.validateChannel(matrixChannel, editor.channelDraft!)
      expect(editor.channelDraft?.showAdvanced).toBe(true)
      expect(editor.channelDraft?.fieldErrors).toEqual({
        "channels.matrix.userId": "Required.",
        "channels.matrix.password": "Required.",
      })
      expect(editor.channelValidation).toEqual({
        ok: false,
        message: "Complete one of: Password or Access Token + Device ID.",
        fieldErrors: {
          "channels.matrix.userId": "Required.",
          "channels.matrix.password": "Required.",
        },
      })
      await waitForFrame(setup, (frame) => frame.includes("channels.matrix.password"))

      editor.navigate("runtime")
      await waitForFrame(setup, (frame) => frame.includes("Configuration   Runtime & security"))
      for (let i = 0; i < 3; i += 1) setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Check sandbox readiness"))
      setup.mockInput.pressArrow("down")
      setup.mockInput.pressEnter()
      await waitForFrame(setup, (frame) => frame.includes("Sandbox isolation test failed."))
      expect(editor.sandboxCheckNotice).toEqual({
        tone: "error",
        text: "Sandbox isolation test failed. Check launcher installation and host limits.",
      })
    } finally {
      editor.destroy()
      setup.renderer.destroy()
    }
  })
})

describe("config grid alignment", () => {
  test("aligns ASCII, CJK, and emoji labels into identical value columns", () => {
    for (const width of [40, 64, 88, 120]) {
      const cases: Array<[string, string]> = [
        ["OpenAI", "Configured"],
        ["智谱清言 GLM", "Available"],
        ["🚀 Fast Model", "200k"],
        ["A very long configuration label that exceeds the column budget", "Enabled"],
      ]
      const valueCols = cases.map(([label, value]) => {
        const row = configColumns(label, value, width)
        expect(Bun.stringWidth(row)).toBeLessThanOrEqual(width)
        const idx = row.lastIndexOf(value)
        expect(idx).toBeGreaterThan(0)
        return Bun.stringWidth(row.slice(0, idx))
      })
      expect(new Set(valueCols).size).toBe(1)
    }
  })

  test("truncates graphemes cleanly without splitting wide characters", () => {
    expect(truncateCell("中文测试标题", 7)).toBe("中文测…")
    expect(Bun.stringWidth(truncateCell("中文测试标题", 7))).toBeLessThanOrEqual(7)
    expect(truncateCell("abc", 1)).toBe("…")
  })
})

function catalogProvider(overrides: Partial<SettingsProvider>): SettingsProvider {
  return {
    name: "openai",
    label: "OpenAI",
    isCustom: false,
    configured: false,
    authType: "api_key",
    isLocal: false,
    apiKeyRequired: true,
    apiBaseRequired: false,
    apiKeyHint: null,
    apiBase: null,
    defaultApiBase: null,
    endpointChoices: [],
    connectionTestSupported: true,
    modelSelectable: true,
    modelCatalog: "official",
    requestApis: ["chat_completions"],
    adapterRequestApis: ["chat_completions"],
    api: null,
    providerApiConfigurable: false,
    supportsOutputLimit: true,
    codexFastModeSupported: false,
    codexUltrafastModels: [],
    advancedFields: [],
    extraHeaders: null,
    extraBody: null,
    extraQuery: null,
    thinkingStyle: null,
    region: null,
    profile: null,
    useProxy: false,
    oauthAccount: null,
    oauthExpiresAt: null,
    oauthLoginSupported: false,
    ...overrides,
  }
}

describe("provider-catalog", () => {
  test("ranks popular providers ahead of obscure ones and matches CJK aliases", () => {
    const list = [
      catalogProvider({ name: "aihubmix", label: "AIHubMix" }),
      catalogProvider({ name: "anthropic", label: "Anthropic" }),
      catalogProvider({ name: "dashscope", label: "DashScope" }),
      catalogProvider({ name: "openai", label: "OpenAI" }),
      catalogProvider({ name: "ollama", label: "Ollama", isLocal: true, modelCatalog: "local" }),
    ]
    const ordered = filterProviders(list, "", "api").map((p) => p.name)
    expect(ordered).toEqual(["openai", "anthropic", "dashscope", "aihubmix"])
    expect(filterProviders(list, "千问", "api").map((p) => p.name)).toEqual(["dashscope"])
    expect(filterProviders(list, "claude", "api").map((p) => p.name)).toEqual(["anthropic"])
    expect(filterProviders(list, "本地", "local").map((p) => p.name)).toEqual(["ollama"])
  })

  test("auto-suggests unique preset names and parses context window shorthands", () => {
    expect(suggestedPresetName("anthropic/claude-sonnet-4-5", [])).toBe("claude-sonnet-4-5")
    expect(suggestedPresetName("anthropic/claude-sonnet-4-5", ["claude-sonnet-4-5"])).toBe("claude-sonnet-4-5 2")
    expect(suggestedPresetName("default", [])).toBe("model")
    expect(formatContextWindow(200_000)).toBe("200k")
    expect(formatContextWindow(1_000_000)).toBe("1m")
    expect(parseContextWindow("200k")).toBe(200_000)
    expect(parseContextWindow("1.5m")).toBe(1_500_000)
    expect(parseContextWindow("0")).toBeNull()
    expect(parseContextWindow("nope")).toBeNull()
  })

  test("formats OAuth live access statuses and provider request toggles", () => {
    const codex = catalogProvider({ name: "openai_codex", label: "OpenAI Codex", authType: "oauth", configured: true })
    expect(providerStatusBadge(codex, "checking")).toEqual({ text: "Checking…", tone: "muted" })
    expect(providerStatusBadge(codex, "available")).toEqual({ text: "Available", tone: "success" })
    expect(providerStatusBadge(codex, "signin_required")).toEqual({ text: "Sign in again", tone: "error" })
    expect(providerStatusBadge(codex, "unreachable")).toEqual({ text: "Network error", tone: "warning" })
    expect(oauthStatusFromCatalog({
      status: "available", source: "remote",
      errorKind: null, models: [], message: null,
    })).toBe("available")
    expect(oauthStatusFromCatalog({
      status: "available", source: "fallback",
      errorKind: "auth_required", models: [], message: null,
    })).toBe("signin_required")
    expect(oauthStatusFromCatalog({
      status: "available", source: "fallback",
      errorKind: "unavailable", models: [], message: null,
    })).toBe("unreachable")

    const toggles = providerRequestToggles(codex)
    expect(toggles).toHaveLength(1)
    expect(toggles[0]!.isEnabled(null)).toBe(false)
    const on = toggles[0]!.apply(null, true)
    expect(on.extraBody).toEqual({ service_tier: "priority" })
    expect(toggles[0]!.isEnabled(on.extraBody)).toBe(true)
    expect(toggles[0]!.apply(on.extraBody, false).extraBody).toEqual({})

    expect(providerRequestToggles(catalogProvider({ name: "openai", providerApiConfigurable: false }))).toEqual([])
    const [openaiSearch] = providerRequestToggles(catalogProvider({ name: "openai", providerApiConfigurable: true }))
    expect(openaiSearch!.isEnabled({ tools: [{ type: "web_search_preview" }] })).toBe(true)
    expect(openaiSearch!.apply(null, true)).toEqual({
      extraBody: { tools: [{ type: "web_search" }] },
      forceResponses: true,
    })
    expect(openaiSearch!.apply({ tools: [{ type: "web_search_preview" }] }, false)).toEqual({
      extraBody: {},
      forceResponses: false,
    })

    const [grokSearch] = providerRequestToggles(catalogProvider({ name: "xai_grok", authType: "oauth" }))
    expect(grokSearch!.isEnabled(null)).toBe(true)
    expect(grokSearch!.apply(null, false)).toEqual({ extraBody: { tools: [] } })
    expect(grokSearch!.isEnabled({ tools: [] })).toBe(false)
  })

  test("validates OAuth authorization payloads strictly", () => {
    expect(decodeOAuthAuthorization({
      status: "authorization_required",
      provider: "github_copilot",
      flow_id: "f1",
      authorization_url: "https://github.com/login/device",
      completion_input: "device_code",
      user_code: "ABCD-1234",
      expires_in: 900,
    })).toEqual({
      provider: "github_copilot",
      flowId: "f1",
      authorizationUrl: "https://github.com/login/device",
      completionInput: "device_code",
      userCode: "ABCD-1234",
    })
    expect(decodeOAuthAuthorization({
      status: "authorization_required",
      provider: "openai_codex",
      flow_id: "f1",
      authorization_url: "javascript:alert(1)",
      completion_input: "callback_url",
    })).toBeNull()
  })
})

describe("runtime-fields", () => {
  test("matches the gateway's editable runtime keys", async () => {
    const fixture = new URL("../../../../tests/webui/fixtures/runtime-config-keys.json", import.meta.url)
    const paths: string[] = await Bun.file(fixture).json()
    expect(RUNTIME_FIELDS.map((field) => field.path).sort()).toEqual(paths.sort())
  })

  test("covers all WebUI runtime groups and enforces conditional visibility", () => {
    const groupIds = new Set(RUNTIME_GROUPS.map((g) => g.id))
    for (const field of RUNTIME_FIELDS) {
      expect(groupIds.has(field.group)).toBe(true)
    }
    const tzField = RUNTIME_FIELDS.find((f) => f.path === "agents.defaults.timezone")!
    expect(isRuntimeFieldVisible(tzField, { "agents.defaults.timezone_mode": "auto" })).toBe(false)
    expect(isRuntimeFieldVisible(tzField, { "agents.defaults.timezone_mode": "manual" })).toBe(true)

    const roBinds = RUNTIME_FIELDS.find((f) => f.path === "tools.exec.sandbox_ro_binds")!
    expect(isRuntimeFieldVisible(roBinds, { "tools.exec.sandbox": "" })).toBe(false)
    expect(isRuntimeFieldVisible(roBinds, { "tools.exec.sandbox": "bwrap" })).toBe(true)
  })

  test("formats and strictly parses numeric, nullable, and list runtime inputs", () => {
    const port = RUNTIME_FIELDS.find((f) => f.path === "gateway.port")!
    expect(parseRuntimeFieldInput(port, "19000")).toEqual({ ok: true, value: 19000 })
    expect(parseRuntimeFieldInput(port, "70000").ok).toBe(false)
    expect(parseRuntimeFieldInput(port, "abc").ok).toBe(false)

    const proxy = RUNTIME_FIELDS.find((f) => f.path === "network.proxy")!
    expect(parseRuntimeFieldInput(proxy, "   ")).toEqual({ ok: true, value: null })
    expect(parseRuntimeFieldInput(proxy, "http://127.0.0.1:7890")).toEqual({
      ok: true,
      value: "http://127.0.0.1:7890",
    })

    const ssrf = RUNTIME_FIELDS.find((f) => f.path === "tools.ssrf_whitelist")!
    expect(parseRuntimeFieldInput(ssrf, "10.0.0.0/8, 192.168.1.1\n127.0.0.1")).toEqual({
      ok: true,
      value: ["10.0.0.0/8", "192.168.1.1", "127.0.0.1"],
    })
    expect(formatRuntimeFieldValue(ssrf, ["10.0.0.0/8", "127.0.0.1"])).toBe("10.0.0.0/8, 127.0.0.1")
    expect(formatRuntimeFieldValue(ssrf, ["a", "b", "c"])).toBe("3 items")
  })

  test("decodes gateway SandboxCheck payloads and rejects phantom legacy fields", () => {
    const passed = decodeSandboxCheck({
      sandbox: {
        state: "passed",
        reason: "",
        launcher: "/usr/bin/bwrap",
        revision: "rev-1",
        supported_backend: "bwrap",
      },
    })
    expect(passed).toEqual({
      state: "passed",
      reason: "",
      launcher: "/usr/bin/bwrap",
      supportedBackend: "bwrap",
    })
    expect(sandboxCheckNotice(passed)).toEqual({
      tone: "success",
      text: "Sandbox check passed (/usr/bin/bwrap)",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: { state: "disabled", reason: "", launcher: null, revision: "rev-2", supported_backend: "bwrap" },
    }))).toEqual({
      tone: "warning",
      text: "Enable shell execution (tools.exec.enable) to use a sandbox.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: { state: "off", reason: "", launcher: null, revision: "rev-3", supported_backend: "bwrap" },
    }))).toEqual({
      tone: "warning",
      text: "Shell sandbox is off.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: {
        state: "unsupported",
        reason: "platform_unsupported",
        launcher: null,
        revision: "rev-4",
        supported_backend: "seatbelt",
      },
    }))).toEqual({
      tone: "error",
      text: "Choose macOS Seatbelt (sandbox-exec), which is supported on this gateway.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: {
        state: "unsupported",
        reason: "platform_unsupported",
        launcher: null,
        revision: "rev-5",
        supported_backend: null,
      },
    }))).toEqual({
      tone: "error",
      text: "Shell sandboxing is not supported on this gateway's OS.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: {
        state: "unavailable",
        reason: "launcher_missing",
        launcher: null,
        revision: "rev-6",
        supported_backend: "bwrap",
      },
    }))).toEqual({
      tone: "error",
      text: "Bubblewrap (bwrap) was not found on the gateway.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: {
        state: "unavailable",
        reason: "probe_failed",
        launcher: "/usr/bin/bwrap",
        revision: "rev-7",
        supported_backend: "bwrap",
      },
    }))).toEqual({
      tone: "error",
      text: "Sandbox isolation test failed. Check launcher installation and host limits.",
    })

    expect(sandboxCheckNotice(decodeSandboxCheck({
      sandbox: {
        state: "unavailable",
        reason: "probe_timeout",
        launcher: "/usr/bin/bwrap",
        revision: "rev-8",
        supported_backend: "bwrap",
      },
    }))).toEqual({
      tone: "error",
      text: "Sandbox check timed out. Check launcher installation and try again.",
    })

    expect(decodeSandboxCheck({ sandbox: { ok: true, status: "ready", message: "bwrap sandbox ready" } })).toBeNull()
    expect(sandboxCheckNotice(null)).toEqual({
      tone: "error",
      text: "Unexpected sandbox check response.",
    })
  })
})
