import { describe, expect, test } from "bun:test"

import type { SettingsProvider } from "../../client"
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

function provider(overrides: Partial<SettingsProvider>): SettingsProvider {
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
    modelApiConfigurable: false,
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
      provider({ name: "aihubmix", label: "AIHubMix" }),
      provider({ name: "anthropic", label: "Anthropic" }),
      provider({ name: "dashscope", label: "DashScope" }),
      provider({ name: "openai", label: "OpenAI" }),
      provider({ name: "ollama", label: "Ollama", isLocal: true, modelCatalog: "local" }),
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
    const codex = provider({ name: "openai_codex", label: "OpenAI Codex", authType: "oauth", configured: true })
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

    expect(providerRequestToggles(provider({ name: "openai", providerApiConfigurable: false }))).toEqual([])
    const [openaiSearch] = providerRequestToggles(provider({ name: "openai", providerApiConfigurable: true }))
    expect(openaiSearch!.isEnabled({ tools: [{ type: "web_search_preview" }] })).toBe(true)
    expect(openaiSearch!.apply(null, true)).toEqual({
      extraBody: { tools: [{ type: "web_search" }] },
      forceResponses: true,
    })
    expect(openaiSearch!.apply({ tools: [{ type: "web_search_preview" }] }, false)).toEqual({
      extraBody: {},
      forceResponses: false,
    })

    const [grokSearch] = providerRequestToggles(provider({ name: "xai_grok", authType: "oauth" }))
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
