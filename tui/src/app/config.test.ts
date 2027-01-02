import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createTestRenderer, MockTreeSitterClient } from "@opentui/core/testing"

import { NanobotTui } from "./app"
import { client as createClient, options, waitUntil } from "./test-support"

describe("NanobotTui /config and onboarding integration", () => {
  const originalLocale = process.env.LC_ALL
  beforeAll(() => { process.env.LC_ALL = "en" })
  afterAll(() => {
    if (originalLocale === undefined) delete process.env.LC_ALL
    else process.env.LC_ALL = originalLocale
  })

  test("paints onboarding immediately before gateway bootstrap and requires double Ctrl+C to exit", async () => {
    const setup = await createTestRenderer({ width: 88, height: 24, exitOnCtrlC: false })
    let exited = false
    const mockClient = {
      ...createClient(),
      requestMutation: async <T = unknown>() => ({} as T),
    }
    const app = NanobotTui.mount(
      setup.renderer,
      {
        ...options,
        apiUrl: "",
        apiToken: "",
        initialView: "config",
        onExit: () => { exited = true },
      },
      mockClient,
      new MockTreeSitterClient({ autoResolveTimeout: 0 }),
    )
    try {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame).toContain("Configuration   Quick start")
      expect(frame).toContain("Starting local gateway")

      setup.mockInput.pressKey("c", { ctrl: true })
      await Bun.sleep(20)
      await setup.renderOnce()
      expect(exited).toBe(false)
      expect(setup.renderer.isDestroyed).toBe(false)
      expect(setup.captureCharFrame()).toContain("Press Ctrl+C again to exit")

      setup.mockInput.pressKey("c", { ctrl: true })
      await waitUntil(() => exited || setup.renderer.isDestroyed)
      expect(exited || setup.renderer.isDestroyed).toBe(true)
    } finally {
      app.stop()
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    }
  })

  test("opens /config and shows both draft actions on a narrow terminal", async () => {
    const setup = await createTestRenderer({ width: 52, height: 24, exitOnCtrlC: false })
    const originalFetch = globalThis.fetch
    let mockSettings = {
      agent: {
        model: "gpt-5",
        provider: "openai",
        resolved_provider: "openai",
        model_preset: "primary",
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
          name: "openai",
          label: "OpenAI",
          is_custom: false,
          configured: true,
          auth_type: "api_key",
          is_local: false,
          api_key_required: true,
          api_base_required: false,
          api_key_hint: "sk-1••••9999",
          api_base: null,
          default_api_base: "https://api.openai.com/v1",
          model_selectable: true,
          model_catalog: "official",
          request_apis: ["chat_completions"],
          adapter_request_apis: ["chat_completions"],
          api: null,
          provider_api_configurable: false,
          codex_fast_mode_supported: false,
          advanced_fields: [],
          use_proxy: false,
        },
      ],
      model_presets: [
        {
          name: "primary",
          model: "gpt-5",
          provider: "openai",
          resolved_provider: "openai",
          active: true,
          is_default: false,
          max_tokens: 8192,
          context_window_tokens: 200_000,
          temperature: 0.1,
          supports_images: true,
          reasoning_effort: null,
          reasoning_effort_values: ["", "low", "high"],
        },
      ],
      model_call_order: ["primary"],
      model_call_order_editable: true,
      model_configuration_migratable: false,
      requires_restart: false,
      restart_required_sections: [],
      restart_required_reasons: [],
      web_search: { provider: "duckduckgo", providers: [] },
      web: { enable: true, use_proxy: false, fetch: { use_jina_reader: false } },
      image_generation: { enabled: false, provider: "", providers: [] },
      transcription: { enabled: false, provider: "", providers: [] },
      runtime_config: {},
      runtime: { config_path: "/tmp/config.json", workspace_path: "/tmp/ws", gateway_host: "127.0.0.1", gateway_port: 18790 },
      advanced: { restrict_to_workspace: true, webui_default_access_mode: "restricted", webui_allow_local_service_access: false, mcp_server_count: 0, exec_enabled: true, exec_sandbox: null },
    }
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/api/settings")) return new Response(JSON.stringify(mockSettings), { status: 200 })
      if (url.endsWith("/api/commands")) return new Response(JSON.stringify({ commands: [] }), { status: 200 })
      if (url.endsWith("/api/webui/skills")) return new Response(JSON.stringify({ skills: [] }), { status: 200 })
      if (url.endsWith("/api/workspaces")) return new Response(JSON.stringify({ workspaces: [], default_access_mode: "restricted" }), { status: 200 })
      return new Response(JSON.stringify({ sessions: [] }), { status: 200 })
    }) as typeof fetch

    const mockClient = {
      ...createClient(),
      requestMutation: async <T = unknown>() => (mockSettings as unknown as T),
    }
    const app = NanobotTui.mount(
      setup.renderer,
      { ...options, apiUrl: "http://127.0.0.1:18790", apiToken: "tok", model: "old-model", modelPreset: "default" },
      mockClient,
      new MockTreeSitterClient({ autoResolveTimeout: 0 }),
    )
    try {
      await app.start()
      await setup.mockInput.typeText("/config")
      setup.mockInput.pressEnter()
      const openDeadline = Date.now() + 1_000
      while (Date.now() < openDeadline) {
        await setup.renderOnce()
        if (setup.captureCharFrame().includes("Configuration   Overview")) break
        await Bun.sleep(5)
      }
      expect(setup.captureCharFrame()).toContain("Configuration   Overview")
      expect(setup.captureCharFrame()).toContain("Models & presets")

      // Editing a provider draft requires confirmation before discarding via Esc
      const editor = (app as unknown as {
        configEditor: {
          openProviderConnect(name: string, ctx: { fromQuickStart: boolean; returnPage: "home" }): void
          providerDraft: { apiKey: string; apiKeyEdited: boolean } | null
        }
      }).configEditor
      editor.openProviderConnect("openai", { fromQuickStart: false, returnPage: "home" })
      editor.providerDraft!.apiKey = "sk-dirty-integration"
      editor.providerDraft!.apiKeyEdited = true
      setup.mockInput.pressEscape()
      await waitUntil(() => setup.captureCharFrame().includes("Unsaved"))
      expect(setup.captureCharFrame()).toContain("Unsaved · Esc discard  Ctrl+S save")
      expect(editor.providerDraft?.apiKey).toBe("sk-dirty-integration")

      setup.mockInput.pressArrow("down")
      await setup.flush()
      const afterMove = setup.captureCharFrame()
      setup.mockInput.pressKey("c", { ctrl: true })
      await setup.flush()
      expect(setup.captureCharFrame()).toContain("Unsaved")
      expect(afterMove).not.toContain("Unsaved")
      expect(editor.providerDraft?.apiKey).toBe("sk-dirty-integration")

      setup.mockInput.pressEscape()
      await waitUntil(() => setup.captureCharFrame().includes("Configuration   Overview"))

      setup.mockInput.pressKey("c", { ctrl: true })
      const deadline = Date.now() + 1_000
      while (Date.now() < deadline) {
        await setup.renderOnce()
        if (!setup.captureCharFrame().includes("Configuration   Overview")) break
        await Bun.sleep(5)
      }
      expect(setup.captureCharFrame()).not.toContain("Configuration   Overview")
      expect(setup.renderer.isDestroyed).toBe(false)
    } finally {
      globalThis.fetch = originalFetch
      app.stop()
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    }
  })
})
