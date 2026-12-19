import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProviderIcon } from "@/components/settings/shared/ProviderIcon";
import { __clearLogoFallbackCacheForTests } from "@/hooks/useLogoFallback";
import { providerBrand } from "@/lib/provider-brand";

describe("settings provider icons", () => {
  beforeEach(__clearLogoFallbackCacheForTests);
  afterEach(cleanup);

  function expectFootprint(icon: Element) {
    expect(icon).toHaveClass("h-8", "w-8", "shrink-0", "overflow-hidden", "rounded-[9px]");
    expect(icon.className.split(/\s+/).some((value) => value.startsWith("border"))).toBe(false);
  }

  it("shows inset brand logos on a single white tile after loading", () => {
    const providers = [
      "openai_codex", "anthropic", "deepseek", "gemini", "longcat", "openrouter", "github_copilot",
      "edenai", "kimi_coding",
    ];
    for (const provider of providers) {
      __clearLogoFallbackCacheForTests();
      const { container } = render(<ProviderIcon provider={provider} showBrandLogos />);
      const icon = container.firstElementChild!;
      const image = icon.querySelector("img")!;
      const fallback = icon.querySelector("span")!;

      expectFootprint(icon);
      expect(icon, provider).toHaveClass("bg-muted");
      expect(fallback, provider).toHaveTextContent(providerBrand(provider)!.initials);
      expect(fallback, provider).toHaveClass("opacity-100");
      expect(image, provider).toHaveClass("h-6", "w-6", "object-contain", "opacity-0");
      expect(image, provider).toHaveAttribute("alt", "");

      fireEvent.load(image);

      expectFootprint(icon);
      expect(icon, provider).toHaveClass("bg-white");
      expect(icon, provider).not.toHaveClass("bg-muted");
      expect(icon, provider).not.toHaveAttribute("style");
      expect(fallback, provider).toHaveClass("opacity-0");
      expect(image, provider).toHaveClass("opacity-100");
      for (const className of ["invert", "grayscale"]) {
        expect(image, `${provider} ${className}`).not.toHaveClass(className);
      }
      cleanup();
    }
  });

  it("does not double-frame primary tiles while preserving unknown fallback assets", () => {
    const providers = [
      "aihubmix", "aimlapi_gateway", "bedrock", "exa", "groq", "lm_studio", "minimax", "minimax_anthropic",
      "modelscope", "moonshot", "olostep", "opencode", "opencode_zen", "opencode_go",
      "shengsuanyun", "tavily", "xai", "xai_grok", "xai-grok", "xiaomi_mimo", "zhipu",
    ];
    for (const provider of providers) {
      __clearLogoFallbackCacheForTests();
      const { container } = render(<ProviderIcon provider={provider} showBrandLogos />);
      const icon = container.firstElementChild!;
      const image = icon.querySelector("img")!;
      expectFootprint(icon);
      expect(image, provider).toHaveAttribute("src", providerBrand(provider)!.logoUrl);
      expect(image, provider).toHaveClass("h-8", "w-8", "object-contain", "opacity-0");

      fireEvent.load(image);
      expect(image, provider).toHaveClass("opacity-100");
      expect(icon, provider).toHaveClass("bg-transparent");
      for (const className of ["bg-white", "bg-muted"]) {
        expect(icon, `${provider} ${className}`).not.toHaveClass(className);
      }

      fireEvent.error(image);
      expect(image, provider).toHaveAttribute("src", providerBrand(provider)!.logoUrls[1]);
      expect(image, provider).toHaveClass("h-6", "w-6", "object-contain", "opacity-0");
      expect(icon, provider).toHaveClass("bg-muted");
      fireEvent.load(image);
      expectFootprint(icon);
      expect(image, provider).toHaveClass("h-6", "w-6", "opacity-100");
      expect(icon, provider).toHaveClass("bg-white");
      expect(icon, provider).not.toHaveClass("bg-transparent");
      cleanup();
    }
  });

  it.each(["aimlapi_gateway", "opencode", "xai_grok"])("fills the compact provider picker icon for %s", (provider) => {
    const { getByTestId } = render(<ProviderIcon provider={provider} showBrandLogos compact />);
    const icon = getByTestId(`provider-logo-${provider}`);
    const image = icon.querySelector("img")!;
    fireEvent.load(image);
    expect(icon).toHaveClass("h-6", "w-6", "rounded-[7px]", "bg-transparent");
    expect(image).toHaveClass("h-6", "w-6", "object-contain");
  });

  it("handles image failures, disabled logos, and unknown or custom providers without changing footprint", () => {
    // 1. Placeholder through alternate URLs and complete image failure
    {
      const { container } = render(<ProviderIcon provider="openai_codex" showBrandLogos />);
      const icon = container.firstElementChild!;
      const fallback = icon.querySelector("span")!;

      for (const url of providerBrand("openai_codex")!.logoUrls) {
        const image = icon.querySelector("img")!;
        expect(image).toHaveAttribute("src", url);
        expect(image).toHaveClass("opacity-0");
        fireEvent.error(image);
        expect(container.firstElementChild).toBe(icon);
        expectFootprint(icon);
        expect(icon).toHaveClass("bg-muted");
        expect(fallback).toHaveClass("opacity-100");
      }

      expect(icon.querySelector("img")).toBeNull();
      expect(fallback).toHaveTextContent("AI");
      expect(icon).toHaveAttribute("aria-hidden", "true");
      cleanup();
    }

    // 2. Disabled brand logos without changing footprint, including cached logos
    {
      __clearLogoFallbackCacheForTests();
      const { container, rerender } = render(<ProviderIcon provider="openai_codex" showBrandLogos />);
      const icon = container.firstElementChild!;
      fireEvent.load(icon.querySelector("img")!);

      rerender(<ProviderIcon provider="openai_codex" showBrandLogos={false} />);
      expect(container.firstElementChild).toBe(icon);
      expectFootprint(icon);
      expect(icon).toHaveClass("bg-muted");
      expect(icon.querySelector("img")).toBeNull();
      expect(icon.querySelector("svg")).not.toBeNull();
      expect(icon).not.toHaveTextContent("AI");

      rerender(<ProviderIcon provider="openai_codex" showBrandLogos />);
      expectFootprint(icon);
      expect(icon).toHaveClass("bg-white");
      expect(icon.querySelector("img")).toHaveClass("opacity-100");
      cleanup();
    }

    // 3. Unknown and custom providers
    {
      __clearLogoFallbackCacheForTests();
      const { container, rerender } = render(<ProviderIcon provider="custom" showBrandLogos />);
      expectFootprint(container.firstElementChild!);
      expect(container.firstElementChild).toHaveClass("bg-muted");
      expect(container.firstElementChild).not.toHaveClass("bg-white");
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("svg")).not.toBeNull();

      rerender(<ProviderIcon provider="my-provider" showBrandLogos />);
      expectFootprint(container.firstElementChild!);
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("svg")).not.toBeNull();
    }
  });
});
