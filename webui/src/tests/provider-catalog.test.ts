import { describe, expect, it } from "vitest";
import {
  COMBINED_PROVIDER_DISPLAY_RANK,
  DEFERRED_MODEL_LIST_PROVIDERS,
  DEFERRED_MODEL_LIST_QUERY_MIN_LENGTH,
  PROVIDER_DISPLAY_RANK,
  PROVIDER_SEARCH_ALIASES,
  applyProviderRequestOption,
  hasHostedSearchTool,
  isHostedSearchTool,
  isProviderRequestOptionEnabled,
  normalizeProviderSearchText,
  providerDisplayRank,
  providerRequestOptions,
  providerSearchAlias,
  suggestedPresetName,
} from "../../../packages/client-events/provider-catalog";

describe("shared provider catalog contract", () => {
  it("exposes consistent display ranking with and without OAuth providers", () => {
    expect(providerDisplayRank("openai")).toBe(0);
    expect(providerDisplayRank("openai")).toBeLessThan(providerDisplayRank("anthropic"));
    expect(providerDisplayRank("ollama")).toBeLessThan(providerDisplayRank("vllm"));
    expect(providerDisplayRank("openai_codex", PROVIDER_DISPLAY_RANK)).toBe(Number.MAX_SAFE_INTEGER);
    expect(providerDisplayRank("openai_codex", COMBINED_PROVIDER_DISPLAY_RANK)).toBe(0);
    expect(providerDisplayRank("openai", COMBINED_PROVIDER_DISPLAY_RANK)).toBe(3);
    expect(providerDisplayRank("unknown_provider")).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("normalizes provider search queries and resolves vendor and CJK aliases", () => {
    expect(normalizeProviderSearchText("MiniMax (Anthropic) - v2.1_beta")).toBe("minimaxanthropicv21beta");
    expect(providerSearchAlias("dashscope")).toContain("百炼");
    expect(providerSearchAlias("dashscope")).toContain("千问");
    expect(providerSearchAlias("ovms")).toContain("OpenVINO");
    expect(providerSearchAlias("nonexistent")).toBe("");
    expect(PROVIDER_SEARCH_ALIASES.anthropic).toContain("claude");
  });

  it("defines deferred model catalog providers and minimum search length", () => {
    expect(DEFERRED_MODEL_LIST_QUERY_MIN_LENGTH).toBe(2);
    expect(DEFERRED_MODEL_LIST_PROVIDERS.has("openrouter")).toBe(true);
    expect(DEFERRED_MODEL_LIST_PROVIDERS.has("orcarouter")).toBe(true);
    expect(DEFERRED_MODEL_LIST_PROVIDERS.has("volcengine_coding_plan")).toBe(true);
    expect(DEFERRED_MODEL_LIST_PROVIDERS.has("openai")).toBe(false);
  });

  it("suggests unique, length-bounded preset names and avoids literal default", () => {
    expect(suggestedPresetName("", [])).toBe("");
    expect(suggestedPresetName("   /   ", [])).toBe("");
    expect(suggestedPresetName("default", [])).toBe("model");
    expect(suggestedPresetName("openai/DEFAULT", ["Model"])).toBe("model 2");
    expect(suggestedPresetName("anthropic/claude-sonnet-4-5", [])).toBe("claude-sonnet-4-5");
    expect(
      suggestedPresetName("anthropic/claude-sonnet-4-5", ["Claude-Sonnet-4-5", "claude-sonnet-4-5 2"]),
    ).toBe("claude-sonnet-4-5 3");

    const longModel = `custom/${"a".repeat(60)}`;
    const first = suggestedPresetName(longModel, []);
    expect(first).toHaveLength(48);
    const second = suggestedPresetName(longModel, [first]);
    expect(second).toHaveLength(48);
    expect(second.endsWith(" 2")).toBe(true);
  });

  it("matches hosted search tools including versioned web_search_* entries", () => {
    expect(isHostedSearchTool(null, "web_search")).toBe(false);
    expect(isHostedSearchTool(["web_search"], "web_search")).toBe(false);
    expect(isHostedSearchTool({ type: 123 }, "web_search")).toBe(false);
    expect(isHostedSearchTool({ type: "web_search" }, "web_search")).toBe(true);
    expect(isHostedSearchTool({ type: "web_search_preview" }, "web_search")).toBe(true);
    expect(isHostedSearchTool({ type: "web_search_2026_01" }, "web_search")).toBe(true);
    expect(isHostedSearchTool({ type: "x_search" }, "x_search")).toBe(true);
    expect(isHostedSearchTool({ type: "x_search_preview" }, "x_search")).toBe(false);
    expect(hasHostedSearchTool([{ type: "file_search" }, { type: "web_search_preview" }], "web_search")).toBe(true);
    expect(hasHostedSearchTool("not-an-array", "web_search")).toBe(false);
  });

  it("gates and mutates codex_fast, openai_search, and grok_x_search extra_body payloads identically", () => {
    expect(providerRequestOptions("deepseek", true)).toEqual([]);
    expect(providerRequestOptions("openai", false)).toEqual([]);

    const [codexFast] = providerRequestOptions("openai_codex", false);
    expect(codexFast?.id).toBe("codex_fast");
    expect(isProviderRequestOptionEnabled(codexFast!, null)).toBe(false);
    expect(applyProviderRequestOption(codexFast!, { keep: true }, true)).toEqual({
      extraBody: { keep: true, service_tier: "priority" },
    });
    expect(applyProviderRequestOption(codexFast!, { keep: true, service_tier: "priority" }, false)).toEqual({
      extraBody: { keep: true },
    });
    expect(applyProviderRequestOption(codexFast!, { service_tier: "auto" }, false)).toEqual({
      extraBody: { service_tier: "auto" },
    });

    const [openaiSearch] = providerRequestOptions("openai", true);
    expect(openaiSearch?.id).toBe("openai_search");
    expect(isProviderRequestOptionEnabled(openaiSearch!, {})).toBe(false);
    expect(
      isProviderRequestOptionEnabled(openaiSearch!, { tools: [{ type: "web_search_preview" }] }),
    ).toBe(true);
    expect(applyProviderRequestOption(openaiSearch!, null, true)).toEqual({
      extraBody: { tools: [{ type: "web_search" }] },
      forceResponses: true,
    });
    expect(
      applyProviderRequestOption(
        openaiSearch!,
        {
          metadata: { owner: "legacy" },
          tools: [{ type: "web_search_preview" }, { type: "file_search" }],
        },
        false,
      ),
    ).toEqual({
      extraBody: {
        metadata: { owner: "legacy" },
        tools: [{ type: "file_search" }],
      },
      forceResponses: false,
    });
    expect(applyProviderRequestOption(openaiSearch!, { tools: [{ type: "web_search" }] }, false)).toEqual({
      extraBody: {},
      forceResponses: false,
    });

    const [grokSearch] = providerRequestOptions("xai_grok", false);
    expect(grokSearch?.id).toBe("grok_x_search");
    expect(isProviderRequestOptionEnabled(grokSearch!, null)).toBe(true);
    expect(isProviderRequestOptionEnabled(grokSearch!, {})).toBe(true);
    expect(isProviderRequestOptionEnabled(grokSearch!, { tools: [] })).toBe(false);
    expect(applyProviderRequestOption(grokSearch!, null, false)).toEqual({
      extraBody: { tools: [] },
    });
    expect(applyProviderRequestOption(grokSearch!, { tools: [] }, true)).toEqual({
      extraBody: { tools: [{ type: "x_search" }] },
    });
  });
});
