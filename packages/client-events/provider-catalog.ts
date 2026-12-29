const OAUTH_PROVIDER_DISPLAY_ORDER = ["openai_codex", "github_copilot", "xai_grok"] as const;
const PROVIDER_DISPLAY_ORDER = [
  "openai", "anthropic", "gemini", "deepseek", "openrouter", "dashscope", "moonshot", "zhipu", "minimax",
  "minimax_anthropic", "volcengine", "siliconflow", "groq", "mistral", "ollama", "lm_studio", "vllm",
] as const;
const rankMap = (names: readonly string[]): ReadonlyMap<string, number> => new Map(names.map((n, i) => [n, i]));
export const PROVIDER_DISPLAY_RANK = rankMap(PROVIDER_DISPLAY_ORDER);
export const COMBINED_PROVIDER_DISPLAY_RANK = rankMap([...OAUTH_PROVIDER_DISPLAY_ORDER, ...PROVIDER_DISPLAY_ORDER]);
export const providerDisplayRank = (name: string, ranks: ReadonlyMap<string, number> = PROVIDER_DISPLAY_RANK): number =>
  ranks.get(name) ?? Number.MAX_SAFE_INTEGER;
export const PROVIDER_SEARCH_ALIASES = {
  aimlapi_gateway: "AI/ML API", anthropic: "claude 克劳德 克勞德", deepseek: "深度求索 深度探索", zhipu: "智谱 智譜 glm z.ai",
  dashscope: "阿里云 百炼 百煉 bailian 通义 通義 千问 千問 qwen", moonshot: "月之暗面 kimi", kimi_coding: "月之暗面 kimi code coding",
  volcengine: "火山引擎 豆包 doubao", volcengine_coding_plan: "火山引擎 豆包 doubao", minimax: "海螺 稀宇",
  minimax_anthropic: "海螺 稀宇", ovms: "OpenVINO Model Server Intel", shengsuanyun: "胜算云 勝算雲",
  siliconflow: "硅基流动 矽基流動 硅基流動", stepfun: "阶跃星辰 階躍星辰", xiaomi_mimo: "小米 mimo", longcat: "美团 美團",
  qianfan: "百度 千帆 文心", ant_ling: "蚂蚁 螞蟻 百灵 百靈",
} as const satisfies Record<string, string>;
export const providerSearchAlias = (providerName: string, aliases: Readonly<Record<string, string>> = PROVIDER_SEARCH_ALIASES): string =>
  aliases[providerName] ?? "";
export const normalizeProviderSearchText = (value: string): string => value.toLocaleLowerCase().replace(/[\s_.()-]+/g, "");
export const DEFERRED_MODEL_LIST_PROVIDERS: ReadonlySet<string> = new Set([
  "aihubmix", "aimlapi_gateway", "byteplus", "byteplus_coding_plan", "huggingface", "modelscope", "novita",
  "openrouter", "orcarouter", "siliconflow", "volcengine", "volcengine_coding_plan",
]);
export const DEFERRED_MODEL_LIST_QUERY_MIN_LENGTH = 2;
const MAX_PRESET_NAME_LENGTH = 48;
export function suggestedPresetName(model: string, existingNames: Iterable<string>): string {
  const segment = model.trim().split("/").filter(Boolean).at(-1) ?? "";
  const base = (segment.toLowerCase() === "default" ? "model" : segment).slice(0, MAX_PRESET_NAME_LENGTH).trim();
  if (!base) return "";
  const used = new Set(Array.from(existingNames, name => name.toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let idx = 2; ; idx++) {
    const suffix = ` ${idx}`, candidate = `${base.slice(0, MAX_PRESET_NAME_LENGTH - suffix.length)}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}
type HostedSearchToolType = "web_search" | "x_search";
export type ProviderRequestOptionId = "codex_fast" | "openai_search" | "grok_x_search";
type ProviderRequestOptionSpec = { readonly id: "codex_fast"; readonly kind: "priority"; readonly forceResponses?: false } |
  { readonly id: "openai_search" | "grok_x_search"; readonly kind: "hosted_tool"; readonly toolType: HostedSearchToolType; readonly defaultEnabled?: boolean; readonly forceResponses?: boolean };
const PROVIDER_REQUEST_OPTION_SPECS: Readonly<Partial<Record<string, readonly ProviderRequestOptionSpec[]>>> = {
  openai_codex: [{ id: "codex_fast", kind: "priority" }],
  openai: [{ id: "openai_search", kind: "hosted_tool", toolType: "web_search", forceResponses: true }],
  xai_grok: [{ id: "grok_x_search", kind: "hosted_tool", toolType: "x_search", defaultEnabled: true }],
};
export function isHostedSearchTool(tool: unknown, toolType: HostedSearchToolType): boolean {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false;
  const t = (tool as Record<string, unknown>).type;
  return typeof t === "string" && (t === toolType || (toolType === "web_search" && t.startsWith("web_search_")));
}
export const hasHostedSearchTool = (tools: unknown, toolType: HostedSearchToolType): boolean =>
  Array.isArray(tools) && tools.some(tool => isHostedSearchTool(tool, toolType));
export const providerRequestOptions = (providerName: string, apiConfigurable: boolean): readonly ProviderRequestOptionSpec[] =>
  (PROVIDER_REQUEST_OPTION_SPECS[providerName] ?? []).filter(option => !option.forceResponses || apiConfigurable);
export function isProviderRequestOptionEnabled(
  option: ProviderRequestOptionSpec, extraBody: Record<string, unknown> | null | undefined,
): boolean {
  if (option.kind === "priority") return extraBody?.service_tier === "priority";
  return extraBody && Object.prototype.hasOwnProperty.call(extraBody, "tools")
    ? hasHostedSearchTool(extraBody.tools, option.toolType) : option.defaultEnabled === true;
}
export function applyProviderRequestOption(
  option: ProviderRequestOptionSpec, extraBody: Record<string, unknown> | null | undefined, enabled: boolean,
): { extraBody: Record<string, unknown>; forceResponses?: boolean } {
  const next: Record<string, unknown> = { ...(extraBody ?? {}) };
  if (option.kind === "priority") {
    if (enabled) next.service_tier = "priority";
    else if (next.service_tier === "priority") delete next.service_tier;
    return { extraBody: next };
  }
  const tools = Array.isArray(next.tools) ? next.tools.filter(t => !isHostedSearchTool(t, option.toolType)) : [];
  if (enabled) tools.push({ type: option.toolType });
  if (tools.length || option.defaultEnabled) next.tools = tools;
  else delete next.tools;
  return option.forceResponses ? { extraBody: next, forceResponses: enabled } : { extraBody: next };
}
