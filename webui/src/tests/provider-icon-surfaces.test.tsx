import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { OverviewSettings } from "@/components/settings/overview/OverviewSettings";
import { ProviderPickerIcon } from "@/components/settings/shared/ModelControls";
import { ModelPresetBadge } from "@/components/thread/ModelPresetBadge";
import { __clearLogoFallbackCacheForTests } from "@/hooks/useLogoFallback";
import { providerBrand } from "@/lib/provider-brand";
import { settingsPayload } from "@/tests/settings-test-utils";

const SURFACES = ["picker", "overview", "composer", "hero"] as const;
type Surface = (typeof SURFACES)[number];

describe("provider logo surfaces", () => {
  beforeEach(__clearLogoFallbackCacheForTests);
  afterEach(cleanup);

  function renderIcon(surface: Surface, provider: string, showBrandLogos = true) {
    const settings = settingsPayload();
    settings.agent.resolved_provider = provider;
    const view = render(surface === "picker"
      ? <ProviderPickerIcon provider={provider} showBrandLogos={showBrandLogos} />
      : surface === "overview"
        ? <OverviewSettings settings={settings} showBrandLogos={showBrandLogos} onSelectSection={() => {}} />
        : <ModelPresetBadge provider={provider} label={provider} isHero={surface === "hero"} />);
    const prefix = surface === "picker" ? "provider-picker" : surface === "overview" ? "overview" : "composer-model";
    return { ...view, icon: () => view.getByTestId(`${prefix}-logo-${provider}`) };
  }

  function expectFrame(surface: Surface, icon: HTMLElement) {
    expect(icon).toHaveClass("shrink-0", "overflow-hidden");
    expect(icon.className.split(/\s+/).some((value) => value.startsWith("border"))).toBe(false);
    if (surface === "composer" || surface === "hero") expect(icon).toHaveClass("h-4", "w-4");
    else expect(icon).toHaveClass("h-5", "w-5");
  }

  function resetScenario() {
    cleanup();
    __clearLogoFallbackCacheForTests();
  }

  it("renders surface-appropriate logos, Moonshot fallback handling, initials exhaustion, and disabled mode", () => {
    for (const surface of SURFACES) {
      const isInlinePill = surface === "composer" || surface === "hero";

      for (const provider of ["openai", "anthropic", "github_copilot", "deepseek", "kimi_coding"]) {
        resetScenario();
        const view = renderIcon(surface, provider);
        const icon = view.icon();
        const image = icon.querySelector("img")!;
        expectFrame(surface, icon);
        expect(icon).toHaveClass("bg-muted");
        expect(image).toHaveClass("opacity-0");
        const fallback = icon.querySelector("span")!;
        expect(fallback).toHaveTextContent(providerBrand(provider)!.initials);
        expect(fallback).toHaveClass("opacity-100");
        fireEvent.load(image);
        expect(fallback).toHaveClass("opacity-0");

        if (!isInlinePill) {
          expect(icon).toHaveClass("bg-white");
          expect(image).toHaveClass("h-3.5", "w-3.5", "opacity-100");
        } else if (provider === "kimi_coding") {
          expect(icon).toHaveClass("bg-white/95", "rounded-full");
          expect(image).toHaveClass("h-3", "w-3", "opacity-100");
        } else if (provider === "deepseek") {
          expect(icon).toHaveClass("bg-transparent");
          expect(icon).not.toHaveClass("bg-white");
          expect(icon).not.toHaveClass("rounded-full");
          expect(image).toHaveClass(surface === "hero" ? "h-3.5" : "h-[15px]", "opacity-100");
        } else {
          expect(icon).toHaveClass("bg-transparent");
          expect(icon).not.toHaveClass("bg-white");
          expect(icon).not.toHaveClass("rounded-full");
          expect(image).toHaveClass(surface === "hero" ? "h-3.5" : "h-[15px]", "dark:invert");
        }
      }

      // Avoids the Moonshot halo and insets unknown fallback images.
      resetScenario();
      {
        const view = renderIcon(surface, "moonshot");
        const icon = view.icon();
        const image = icon.querySelector("img")!;
        expectFrame(surface, icon);
        fireEvent.load(image);
        expect(icon).toHaveClass("bg-transparent");
        expect(icon).not.toHaveClass("bg-white");
        expect(image).toHaveClass(isInlinePill ? "h-full" : "h-5");
        fireEvent.error(image);
        expect(image).toHaveAttribute("src", providerBrand("moonshot")!.logoUrls[1]);
        expect(icon).toHaveClass("bg-muted");
        expect(image).toHaveClass(isInlinePill ? "h-3" : "h-3.5", "opacity-0");
        fireEvent.load(image);
        expect(icon).toHaveClass(isInlinePill ? "bg-white/95" : "bg-white");
        expect(image).toHaveClass("opacity-100");
      }

      // Falls back to initials when every URL fails.
      resetScenario();
      {
        const view = renderIcon(surface, "moonshot");
        for (const url of providerBrand("moonshot")!.logoUrls) {
          const image = view.container.querySelector("img")!;
          expect(image).toHaveAttribute("src", url);
          fireEvent.error(image);
        }
        expect(view.container).toHaveTextContent("MS");
        expect(view.container.querySelector(`img[src="${providerBrand("moonshot")!.logoUrl}"]`)).toBeNull();
      }

      if (surface === "picker" || surface === "overview") {
        resetScenario();
        const view = renderIcon(surface, "moonshot", false);
        expect(view.container.querySelector("img")).toBeNull();
      }
    }
  });

  it("preserves the unconfigured-provider warning", () => {
    const view = render(<ProviderPickerIcon provider="moonshot" showBrandLogos unconfigured />);
    expect(view.getByTestId("provider-picker-unconfigured-icon")).toHaveClass("text-amber-700");
    expect(view.container.querySelector("img")).toBeNull();
  });
});
