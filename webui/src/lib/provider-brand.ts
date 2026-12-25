import anthropicLogo from "@/assets/providers/anthropic.svg";
import deepseekLogo from "@/assets/providers/deepseek-color.svg";
import geminiLogo from "@/assets/providers/gemini-color.svg";
import openaiLogo from "@/assets/providers/openai.svg";

type ProviderLogoLayout = "tile" | "monochrome" | "mark";
type ProviderLogoSurface = ProviderLogoLayout | "plate";

type ProviderBrand = ReturnType<typeof brand>;
type OptionalName = string | null | undefined;

function favicons(domain: string, browserSafe: boolean) {
  const host = domain.split("/", 1)[0].trim() || domain;
  const encoded = encodeURIComponent(host);
  const direct = `https://${host}/favicon.ico`;
  const duck = `https://icons.duckduckgo.com/ip3/${encoded}.ico`;
  const google = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`;
  // Many sites serve favicons with Cross-Origin-Resource-Policy: same-origin.
  return browserSafe ? [`https://favicon.im/${encoded}?larger=true`, google, duck, direct] : [direct, duck, google];
}

export const faviconUrls = (domain: string) => favicons(domain, false);
export const browserSafeFaviconUrls = (domain: string) => favicons(domain, true);

function brand(
  domain: string | null,
  color: string,
  initials: string,
  logoLayout?: ProviderLogoLayout,
  ...overrides: string[]
) {
  const logoUrls = domain ? [...new Set([...overrides, ...browserSafeFaviconUrls(domain)])] : overrides;
  return { logoUrl: logoUrls[0], logoUrls, color, initials, ...(logoLayout && { logoLayout }) };
}

function domainFromLogoUrl(url: OptionalName): string | null {
  if (!url || url.startsWith("/")) return null;
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return null;
    const host = parsed.hostname.toLowerCase();
    if (host === "www.google.com" || host === "google.com") return parsed.searchParams.get("domain");
    if (host === "icons.duckduckgo.com") {
      const match = parsed.pathname.match(/^\/ip3\/(.+)\.ico$/);
      return match ? decodeURIComponent(match[1]) : null;
    }
    if (host === "favicon.im") return decodeURIComponent(parsed.pathname.slice(1)) || null;
    return host.replace(/^www\./, "");
  } catch {
    return null;
  }
}

export function isGenericRepositoryLogoUrl(logoUrl: OptionalName): boolean {
  return /^github\.com(?:\/|$)/i.test(domainFromLogoUrl(logoUrl?.trim()) ?? "");
}

export function logoFallbackUrls(logoUrl: OptionalName): string[] {
  const value = logoUrl?.trim();
  if (!value) return [];
  const domain = domainFromLogoUrl(value);
  return domain ? [...new Set([value, ...faviconUrls(domain)])] : [value];
}

const ALIASES: Record<string, { brand: string; label?: string }> = {
  brave_search: { brand: "brave", label: "Brave Search" },
  byteplus_coding_plan: { brand: "byteplus", label: "BytePlus" },
  mimo: { brand: "xiaomi_mimo" },
  minimaxAnthropic: { brand: "minimax", label: "MiniMax" },
  minimax_anthropic: { brand: "minimax", label: "MiniMax" },
  openai_codex: { brand: "openai", label: "OpenAI" },
  opencode_zen: { brand: "opencode" },
  opencode_go: { brand: "opencode" },
  "xai-grok": { brand: "xai", label: "xAI" },
  xai_grok: { brand: "xai", label: "xAI" },
  xiaomi: { brand: "xiaomi_mimo" },
  volcengine_coding_plan: { brand: "volcengine", label: "Volcengine" },
};

const SEARXNG_ICON = "https://raw.githubusercontent.com/searxng/searxng/master/searx/static/themes/simple/img/favicon";
const PROVIDER_BRANDS: Record<string, ProviderBrand> = {
  aihubmix: brand("aihubmix.com", "#111827", "AH", "tile"),
  aimlapi_gateway: brand("aimlapi.com", "#111827", "AM", "tile"),
  ant_ling: brand("ant-ling.com", "#7C3AED", "AL"),
  anthropic: brand("anthropic.com", "#D97757", "A", "monochrome", anthropicLogo),
  assemblyai: brand("assemblyai.com", "#111827", "AA"),
  atomic_chat: brand("atomic.chat", "#111827", "AC"),
  azure_openai: brand("azure.microsoft.com", "#0078D4", "AZ"),
  bedrock: brand("aws.amazon.com", "#FF9900", "AWS", "tile"),
  bocha: brand("bochaai.com", "#2563EB", "B"),
  brave: brand("brave.com", "#FB542B", "B"),
  byteplus: brand("byteplus.com", "#325CFF", "BP"),
  dashscope: brand("dashscope.aliyun.com", "#FF6A00", "DS"),
  deepseek: brand("deepseek.com", "#4D6BFE", "DS", "mark", deepseekLogo),
  duckduckgo: brand("duckduckgo.com", "#DE5833", "DDG"),
  edenai: brand("edenai.co", "#080F35", "EA", undefined,
    "https://cdn.prod.website-files.com/61e7d259b7746e2d1df0b68d/6a63231f5c459827c2d18d7a_eden%20ai%20logo%20light.png"),
  exa: brand("exa.ai", "#5B5BF6", "E", "tile"),
  gemini: brand("gemini.google.com", "#4285F4", "G", "mark", geminiLogo),
  github_copilot: brand("github.com", "#24292F", "GH", "monochrome",
    "https://raw.githubusercontent.com/primer/octicons/main/icons/copilot-24.svg"),
  groq: brand("groq.com", "#F55036", "GQ", "tile", "https://groq.com/favicon.svg"),
  huggingface: brand("huggingface.co", "#FF9D00", "HF"),
  jina: brand("jina.ai", "#7C3AED", "J"),
  kagi: brand("kagi.com", "#FFB319", "K"),
  keenable: brand("keenable.ai", "#0EA5E9", "K"),
  kimi_coding: brand("kimi.com", "#1783FF", "K", undefined,
    "https://raw.githubusercontent.com/MoonshotAI/Branding-Guide/main/scenarios/04-k-only/k-only-light.svg"),
  lm_studio: brand("lmstudio.ai", "#111827", "LM", "tile"),
  longcat: brand("longcat.ai", "#4F8CFF", "LC", undefined,
    "https://s3plus.meituan.net/aigc-media-resources/longcat/yeqian-logo.svg"),
  minimax: brand("minimax.io", "#111827", "MM", "tile"),
  mistral: brand("mistral.ai", "#FA520F", "M"),
  modelscope: brand("modelscope.cn", "#5B5BF6", "MS", "tile"),
  moonshot: brand("moonshot.ai", "#111827", "MS", "tile", "https://statics.kimi.ai/moonshot-ai/favicon.ico"),
  novita: brand("novita.ai", "#7C3AED", "N"),
  olostep: brand("olostep.com", "#111827", "O", "tile"),
  nvidia: brand("nvidia.com", "#76B900", "NV"),
  ollama: brand("ollama.com", "#111827", "O"),
  openai: brand("openai.com", "#111827", "AI", "monochrome", openaiLogo),
  opencode: brand("opencode.ai", "#111827", "OC", "tile", "https://opencode.ai/favicon-96x96-v3.png"),
  openrouter: brand("openrouter.ai", "#111827", "OR", "mark",
    "https://openrouter.ai/brand/logos/transparent/glyph/svg/glyph-grape.svg"),
  orcarouter: brand("orcarouter.ai", "#111827", "OR"),
  ovms: brand("openvino.ai", "#0071C5", "OV"),
  qianfan: brand("cloud.baidu.com", "#2932E1", "QF"),
  searxng: brand(null, "#3050FF", "SX", undefined, `${SEARXNG_ICON}.svg`, `${SEARXNG_ICON}.png`),
  shengsuanyun: brand("shengsuanyun.com", "#5742EE", "SSY", "tile", "https://www.shengsuanyun.com/svg/logo-C_e87Vaj.svg"),
  siliconflow: brand("siliconflow.cn", "#111827", "SF"),
  skywork: brand("skywork.ai", "#5B5BF6", "SW"),
  stepfun: brand("stepfun.com", "#2F6BFF", "SF", undefined, "https://www.stepfun.com/step_favicon.svg"),
  tavily: brand("tavily.com", "#111827", "T", "tile"),
  volcengine: brand("volcengine.com", "#1664FF", "VE"),
  vllm: brand("vllm.ai", "#2563EB", "VL"),
  xiaomi_mimo: brand("mimo.xiaomi.com", "#FF6900", "MI", "tile",
    "https://cdn.cnbj1.fds.api.mi-img.com/aife/mimo-blog-fe/doc_build/mimo.ico"),
  xai: brand("x.ai", "#111827", "xAI", "tile"),
  zhipu: brand("z.ai", "#155EEF", "Z", "tile",
    "https://mintcdn.com/zhipu-32152247/B_E8wI-eiNa1QlPV/logo/dark.svg",
    "https://z-cdn.chatglm.cn/z-ai/static/logo.svg",
    "https://www.google.com/s2/favicons?domain=z.ai&sz=64",
  ),
};

export function providerBrand(provider: OptionalName): ProviderBrand | null {
  if (!provider) return null;
  const key = ALIASES[provider]?.brand ?? provider;
  return Object.hasOwn(PROVIDER_BRANDS, key) ? PROVIDER_BRANDS[key] : null;
}

export function providerLogoSurface(info: ProviderBrand | null | undefined, logoUrl: OptionalName): ProviderLogoSurface {
  return info?.logoLayout && logoUrl === info.logoUrl ? info.logoLayout : "plate";
}

export function providerDisplayLabel(
  providers: Array<{ name: string; label: string }>,
  value: OptionalName,
): string {
  if (!value) return "";
  return providers.find(provider => provider.name === value)?.label ?? ALIASES[value]?.label ?? value;
}

export function inferProviderFromModelName(modelName: OptionalName): string | null {
  const normalized = modelName?.trim().toLowerCase();
  if (!normalized) return null;
  const prefix = normalized.split(/[/:]/)[0];
  if (providerBrand(prefix)) return prefix;
  if (/claude|anthropic/.test(normalized)) return "anthropic";
  if (/gpt-|^o\d|chatgpt|openai/.test(normalized)) return "openai";
  if (/deepseek/.test(normalized)) return "deepseek";
  if (/gemini/.test(normalized)) return "gemini";
  if (/modelscope/.test(normalized)) return "modelscope";
  if (/qwen|dashscope/.test(normalized)) return "dashscope";
  if (/kimi|moonshot/.test(normalized)) return "moonshot";
  if (/minimax/.test(normalized)) return "minimax";
  if (/mistral|mixtral/.test(normalized)) return "mistral";
  if (/skywork|skyclaw/.test(normalized)) return "skywork";
  if (/ring-/.test(normalized)) return "ant_ling";
  return null;
}
