import { describe, expect, it } from "vitest";

import {
  browserSafeFaviconUrls,
  faviconUrls,
  isGenericRepositoryLogoUrl,
  logoFallbackUrls,
  providerBrand,
  providerLogoSurface,
} from "@/lib/provider-brand";

describe("provider brand logos", () => {
  it("bundles primary logos locally and resolves official first-party provider brands and aliases", () => {
    for (const provider of ["deepseek", "anthropic", "openai", "openai_codex", "gemini"]) {
      const brand = providerBrand(provider);
      expect(brand?.logoUrl, provider).toMatch(/^\/src\/assets\/providers\/.*\.svg$/);
      expect(brand?.logoUrl, provider).toBe(brand?.logoUrls[0]);
    }
    expect(providerBrand("deepseek")?.initials).toBe("DS");

    expect(providerBrand("edenai")?.logoUrl).toContain("cdn.prod.website-files.com/");
    expect(providerBrand("opencode")?.logoUrl).toBe("https://opencode.ai/favicon-96x96-v3.png");
    expect(providerBrand("opencode_zen")).toBe(providerBrand("opencode"));
    expect(providerBrand("opencode_go")).toBe(providerBrand("opencode"));
    expect(providerBrand("kimi_coding")?.logoUrl).toBe(
      "https://raw.githubusercontent.com/MoonshotAI/Branding-Guide/main/scenarios/04-k-only/k-only-light.svg",
    );
    expect(providerBrand("kimi_coding")).not.toBe(providerBrand("moonshot"));

    expect(providerBrand("zhipu")?.logoUrls[0]).toBe("https://mintcdn.com/zhipu-32152247/B_E8wI-eiNa1QlPV/logo/dark.svg");
    expect(providerBrand("zhipu")?.logoUrls).toContain("https://z-cdn.chatglm.cn/z-ai/static/logo.svg");
    expect(providerBrand("zhipu")?.logoUrls).toContain("https://www.google.com/s2/favicons?domain=z.ai&sz=64");
    expect(providerBrand("zhipu")?.logoUrls).toContain("https://z.ai/favicon.ico");
    expect(providerBrand("zhipu")?.initials).toBe("Z");

    const longcatLogo = "https://s3plus.meituan.net/aigc-media-resources/longcat/yeqian-logo.svg";
    expect(providerBrand("longcat")?.logoUrl).toBe(longcatLogo);
    expect(providerBrand("longcat")?.logoUrls).toEqual([
      longcatLogo,
      ...browserSafeFaviconUrls("longcat.ai"),
    ]);

    expect(providerBrand("stepfun")?.logoUrls[0]).toBe("https://www.stepfun.com/step_favicon.svg");
    expect(providerBrand("xiaomi_mimo")?.logoUrls[0]).toBe("https://cdn.cnbj1.fds.api.mi-img.com/aife/mimo-blog-fe/doc_build/mimo.ico");
    expect(providerBrand("mimo")).toBe(providerBrand("xiaomi_mimo"));
    expect(providerBrand("xiaomi")).toBe(providerBrand("xiaomi_mimo"));

    expect(providerBrand("github_copilot")?.logoUrl).toBe("https://raw.githubusercontent.com/primer/octicons/main/icons/copilot-24.svg");

    const searxng = providerBrand("searxng")!;
    expect(searxng.logoUrl).toBe(searxng.logoUrls[0]);
    expect(searxng.logoUrls).toEqual([
      "https://raw.githubusercontent.com/searxng/searxng/master/searx/static/themes/simple/img/favicon.svg",
      "https://raw.githubusercontent.com/searxng/searxng/master/searx/static/themes/simple/img/favicon.png",
    ]);

    expect(providerBrand("openrouter")?.logoUrl).toBe("https://openrouter.ai/brand/logos/transparent/glyph/svg/glyph-grape.svg");
    expect(providerBrand("openrouter")?.logoUrls).toContain("https://openrouter.ai/favicon.ico");
    expect(providerBrand("openrouter")?.initials).toBe("OR");

    expect(providerBrand("xai_grok")?.logoUrls).toContain("https://x.ai/favicon.ico");
    expect(providerBrand("xai-grok")?.initials).toBe("xAI");

    for (const [provider, domain, initials] of [
      ["assemblyai", "assemblyai.com", "AA"],
      ["bocha", "bochaai.com", "B"],
      ["keenable", "keenable.ai", "K"],
    ] as const) {
      const brand = providerBrand(provider);
      expect(brand?.logoUrls, provider).toContain(`https://${domain}/favicon.ico`);
      expect(brand?.initials, provider).toBe(initials);
    }
  });

  it("builds ordered favicon fallback chains and identifies generic repository host logos", () => {
    expect(faviconUrls("z.ai")).toEqual([
      "https://z.ai/favicon.ico",
      "https://icons.duckduckgo.com/ip3/z.ai.ico",
      "https://www.google.com/s2/favicons?domain=z.ai&sz=64",
    ]);

    expect(browserSafeFaviconUrls("openai.com")).toEqual([
      "https://favicon.im/openai.com?larger=true",
      "https://www.google.com/s2/favicons?domain=openai.com&sz=64",
      "https://icons.duckduckgo.com/ip3/openai.com.ico",
      "https://openai.com/favicon.ico",
    ]);

    expect(logoFallbackUrls("https://www.google.com/s2/favicons?domain=browserbase.com&sz=64")).toEqual([
      "https://www.google.com/s2/favicons?domain=browserbase.com&sz=64",
      "https://browserbase.com/favicon.ico",
      "https://icons.duckduckgo.com/ip3/browserbase.com.ico",
    ]);

    expect(logoFallbackUrls("https://www.google.com/s2/favicons?domain=github.com/HKUDS/CLI-Anything&sz=64")).toEqual([
      "https://www.google.com/s2/favicons?domain=github.com/HKUDS/CLI-Anything&sz=64",
      "https://github.com/favicon.ico",
      "https://icons.duckduckgo.com/ip3/github.com.ico",
      "https://www.google.com/s2/favicons?domain=github.com%2FHKUDS%2FCLI-Anything&sz=64",
    ]);

    expect(
      isGenericRepositoryLogoUrl(
        "https://www.google.com/s2/favicons?domain=github.com/HKUDS/CLI-Anything&sz=64",
      ),
    ).toBe(true);
    expect(isGenericRepositoryLogoUrl("https://github.com/favicon.ico")).toBe(true);
    expect(isGenericRepositoryLogoUrl("https://raw.githubusercontent.com/org/repo/logo.svg")).toBe(false);
    expect(isGenericRepositoryLogoUrl("https://blender.org/favicon.ico")).toBe(false);
  });

  it("classifies primary brand logo surfaces and falls back to plate on proxy URLs", () => {
    for (const provider of ["openai", "openai_codex", "anthropic", "github_copilot"]) {
      const brand = providerBrand(provider)!;
      expect(providerLogoSurface(brand, brand.logoUrl), provider).toBe("monochrome");
      expect(providerLogoSurface(brand, brand.logoUrls[1]), `${provider} fallback`).toBe("plate");
    }
    for (const provider of ["deepseek", "gemini", "openrouter"]) {
      const brand = providerBrand(provider)!;
      expect(providerLogoSurface(brand, brand.logoUrl), provider).toBe("mark");
      expect(providerLogoSurface(brand, brand.logoUrls[1]), `${provider} fallback`).toBe("plate");
    }
    const moonshot = providerBrand("moonshot")!;
    expect(providerLogoSurface(moonshot, moonshot.logoUrl)).toBe("tile");
    expect(providerLogoSurface(moonshot, moonshot.logoUrls[1])).toBe("plate");

    const kimi = providerBrand("kimi_coding")!;
    expect(providerLogoSurface(kimi, kimi.logoUrl)).toBe("plate");
    expect(providerLogoSurface(null, null)).toBe("plate");
  });
});
