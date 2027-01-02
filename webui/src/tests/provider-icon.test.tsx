import { cleanup, fireEvent, render, act, screen, within, render as renderUI, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderIcon } from "@/components/settings/shared/ProviderIcon";
import { __clearLogoFallbackCacheForTests } from "@/hooks/useLogoFallback";
import { providerBrand } from "@/lib/provider-brand";
import { OverviewSettings } from "@/components/settings/overview/OverviewSettings";
import { ProviderPickerIcon } from "@/components/settings/shared/ModelControls";
import { ModelPresetBadge } from "@/components/thread/ModelPresetBadge";
import { settingsPayload } from "@/tests/settings-test-utils";
import { ProviderParameterFields } from "@/components/settings/models/ProviderParameterFields";
import i18n from "@/i18n";
import { ApiError } from "@/lib/api";
import { type ComponentProps, type ReactElement, useState } from "react";
import { ModelFallbackNotice } from "@/components/thread/ModelFallbackNotice";
import { ThreadToastViewport } from "@/components/ui/toast";
import type { SessionModelOptions } from "@/lib/types";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";

describe("provider-icon", () => {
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
        const { container } = render(<ProviderIcon provider={provider} />);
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
        const { container } = render(<ProviderIcon provider={provider} />);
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
      const { getByTestId } = render(<ProviderIcon provider={provider} compact />);
      const icon = getByTestId(`provider-logo-${provider}`);
      const image = icon.querySelector("img")!;
      fireEvent.load(image);
      expect(icon).toHaveClass("h-6", "w-6", "rounded-[7px]", "bg-transparent");
      expect(image).toHaveClass("h-6", "w-6", "object-contain");
    });

    it("handles image failures and unknown or custom providers without changing footprint", () => {
      {
        const { container } = render(<ProviderIcon provider="openai_codex" />);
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

      {
        __clearLogoFallbackCacheForTests();
        const { container, rerender } = render(<ProviderIcon provider="custom" />);
        expectFootprint(container.firstElementChild!);
        expect(container.firstElementChild).toHaveClass("bg-muted");
        expect(container.firstElementChild).not.toHaveClass("bg-white");
        expect(container.querySelector("img")).toBeNull();
        expect(container.querySelector("svg")).not.toBeNull();

        rerender(<ProviderIcon provider="my-provider" />);
        expectFootprint(container.firstElementChild!);
        expect(container.querySelector("img")).toBeNull();
        expect(container.querySelector("svg")).not.toBeNull();
      }
    });
  });
});

describe("provider-icon-surfaces", () => {
  const SURFACES = ["picker", "overview", "composer", "hero"] as const;
  type Surface = (typeof SURFACES)[number];

  describe("provider logo surfaces", () => {
    beforeEach(__clearLogoFallbackCacheForTests);
    afterEach(cleanup);

    function renderIcon(surface: Surface, provider: string) {
      const settings = settingsPayload();
      settings.agent.resolved_provider = provider;
      const view = render(surface === "picker"
        ? <ProviderPickerIcon provider={provider} />
        : surface === "overview"
          ? <OverviewSettings settings={settings} onSelectSection={() => {}} />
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

    it("renders surface-appropriate logos and falls back to initials after exhausting Moonshot URLs", () => {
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
      }
    });

    it("preserves the unconfigured-provider warning", () => {
      const view = render(<ProviderPickerIcon provider="moonshot" unconfigured />);
      expect(view.getByTestId("provider-picker-unconfigured-icon")).toHaveClass("text-amber-700");
      expect(view.container.querySelector("img")).toBeNull();
    });
  });
});

describe("provider-parameter-fields", () => {
  beforeEach(async () => { await i18n.changeLanguage("en"); });
  afterEach(cleanup);

  const form = { extraHeaders: "", extraQuery: "", extraBody: "{}" };

  it.each([
    { field: "extra_headers", formKey: "extraHeaders", title: "请求头" },
    { field: "extra_query", formKey: "extraQuery", title: "查询参数" },
  ] as const)("localizes a rejected secret mask in $field and allows a corrected retry", async ({ field, formKey, title }) => {
    await i18n.changeLanguage("zh-CN");
    const save = vi.fn().mockRejectedValueOnce(new ApiError(400, `${field}.X-Token: Input should be a valid string`)).mockResolvedValue(undefined);
    render(<ProviderParameterFields inherit fields={[field]} form={form} onChange={vi.fn()} onSave={save} />);
    fireEvent.click(screen.getByRole("button", { name: `${title} 使用提供商设置 编辑` }));
    const dialog = screen.getByRole("dialog", { name: title });
    const editor = within(dialog).getByRole("textbox");
    fireEvent.change(editor, { target: { value: '{"X-Token":"••••••••"}' } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("掩码没有对应的已保存密钥。请输入实际值，或删除该项。");
    expect(editor).toHaveValue('{"X-Token":"••••••••"}');
    expect(editor).toHaveFocus();
    fireEvent.change(editor, { target: { value: '{"X-Token":"fixture-value"}' } });
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "保存" })); });
    expect(save).toHaveBeenLastCalledWith({ [formKey]: '{"X-Token":"fixture-value"}' });
    expect(screen.queryByRole("dialog", { name: title })).not.toBeInTheDocument();
  });

  it.each([
    { field: "extra_headers", formKey: "extraHeaders", title: "Headers" },
    { field: "extra_query", formKey: "extraQuery", title: "Query parameters" },
  ] as const)("lets the gateway preserve an existing masked secret in $field", async ({ field, formKey, title }) => {
    const masked = '{"X-Token":"••••••••"}';
    const save = vi.fn().mockResolvedValue(undefined);
    render(<ProviderParameterFields inherit fields={[field]} form={{ ...form, [formKey]: masked }} onChange={vi.fn()} onSave={save} />);
    fireEvent.click(screen.getByRole("button", { name: `${title} Entries: 1 Edit` }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save" })); });
    expect(save).toHaveBeenCalledWith({ [formKey]: masked });
    expect(screen.queryByRole("dialog", { name: title })).not.toBeInTheDocument();
  });

  it("closes an unchanged unmasked parameter editor without saving", () => {
    const save = vi.fn();
    render(<ProviderParameterFields fields={["extra_headers"]} form={{ ...form, extraHeaders: '{"X-Route":"demo"}' }} onChange={vi.fn()} onSave={save} />);
    fireEvent.click(screen.getByRole("button", { name: "Headers Entries: 1 Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(save).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Headers" })).not.toBeInTheDocument();
  });

  it("distinguishes a new preset draft from persisted settings and validates before applying", async () => {
    const change = vi.fn();
    render(<ProviderParameterFields inherit draft fields={["extra_headers"]} form={form} onChange={change} />);
    fireEvent.click(screen.getByRole("button", { name: "Headers Use provider settings Edit" }));
    const dialog = screen.getByRole("dialog", { name: "Headers" });
    expect(dialog).toHaveAccessibleDescription("Save the new preset to apply these settings.");
    const editor = within(dialog).getByRole("textbox");
    for (const value of ["broken", "[]", '{"X-Route":123}']) {
      fireEvent.change(editor, { target: { value } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Use in preset" }));
      expect(await within(dialog).findByRole("alert")).toBeVisible();
      expect(change).not.toHaveBeenCalled();
      expect(editor).toHaveFocus();
    }
    fireEvent.change(editor, { target: { value: '{"X-Route":"demo"}' } });
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "Use in preset" })); });
    expect(change).toHaveBeenCalledTimes(1);
    expect(change).toHaveBeenCalledWith({ extraHeaders: '{"X-Route":"demo"}' });
  });

  it("waits for persistence, keeps errors and drafts in place, and lets users cancel a failed save", async () => {
    let rejectSave!: (reason: Error) => void;
    const save = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectSave = reject; }));
    const change = vi.fn();
    render(<ProviderParameterFields inherit fields={["extra_body"]} form={form} onChange={change} onSave={save} />);
    fireEvent.click(screen.getByRole("button", { name: "Body parameters Use provider settings Edit" }));
    const dialog = screen.getByRole("dialog", { name: "Body parameters" });
    const editor = within(dialog).getByRole("textbox");
    fireEvent.change(editor, { target: { value: '{"watermark":false}' } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(within(dialog).getByRole("button", { name: i18n.t("settings.actions.saving") })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(dialog).toBeVisible();
    await act(async () => rejectSave(new Error("Connection lost. Try again.")));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Connection lost. Try again.");
    expect(editor).toHaveValue('{"watermark":false}');
    expect(editor).toHaveFocus();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(change).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Body parameters Use provider settings Edit" }));
    expect(screen.getByRole("textbox")).toHaveValue("{}");
  });

  it("visually disables parameter triggers and explains why when disabledReason is provided", () => {
    render(
      <ProviderParameterFields
        inherit
        disabled
        disabledReason="Save pending preset changes before editing request parameters."
        fields={["extra_headers"]}
        form={form}
        onChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Headers Use provider settings Edit" });
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveClass("disabled:opacity-50", "disabled:cursor-not-allowed");
    expect(trigger).toHaveAccessibleDescription("Save pending preset changes before editing request parameters.");
    expect(screen.getByText("Save pending preset changes before editing request parameters.")).toBeVisible();
  });
});

describe("model-fallback-notice", () => {
  const render = (element: ReactElement) => renderUI(element, { wrapper: ThreadToastViewport });

  describe("model fallback notice", () => {
    beforeEach(__clearLogoFallbackCacheForTests);
    afterEach(cleanup);

    it("renders as a centered persistent toast and labels its model-settings destination", () => {
      const onOpenSettings = vi.fn();
      render(<ModelFallbackNotice model="xai-grok/grok-4.5" reauthProvider="openai_codex"
        reauthProviderLabel="OpenAI Codex" onDismiss={vi.fn()} onOpenSettings={onOpenSettings} />);
      const card = screen.getByRole("status").closest(".toast-card");
      expect(card).toHaveAttribute("data-toast-timed", "false");
      expect(card).toHaveClass("items-center");
      expect(card).not.toHaveClass("items-start");
      fireEvent.click(screen.getByRole("button", { name: "Open model settings" }));
      expect(onOpenSettings).toHaveBeenCalledOnce();
    });

    it.each(["openai_codex", "xai_grok", "github_copilot"])("shows the rejected %s provider, not the backup", (provider) => {
      render(<ModelFallbackNotice model="deepseek/deepseek-chat" reauthProvider={provider}
        reauthProviderLabel={provider} onDismiss={vi.fn()} />);
      const tile = screen.getByTestId("model-fallback-notice-logo");
      const image = tile.querySelector("img")!;
      expect(image).toHaveAttribute("src", providerBrand(provider)!.logoUrl);
      expect(image).toHaveAttribute("alt", "");
      expect(tile).toHaveAttribute("aria-hidden", "true");
      expect(tile).toHaveClass("h-4", "w-4", "rounded-full");
      fireEvent.load(image);
      expect(tile).toHaveClass("bg-transparent");
      expect(tile).not.toHaveClass("bg-white");
      if (provider === "xai_grok") {
        expect(tile).toHaveClass("rounded-full");
        expect(image).toHaveClass("h-full", "w-full");
      } else {
        expect(tile).not.toHaveClass("rounded-full");
        expect(image).toHaveClass("dark:invert");
      }
      for (const url of providerBrand(provider)!.logoUrls) {
        expect(tile.querySelector("img")).toHaveAttribute("src", url);
        fireEvent.error(tile.querySelector("img")!);
      }
      expect(tile.querySelector("img")).toBeNull();
      expect(tile).toHaveTextContent(providerBrand(provider)!.initials.slice(0, 2));
    });

    it("uses the fallback model's brand for a generic notice", () => {
      render(<ModelFallbackNotice model="xai-grok/grok-4.5" onDismiss={vi.fn()} />);
      expect(screen.getByTestId("model-fallback-notice-logo").querySelector("img"))
        .toHaveAttribute("src", providerBrand("xai_grok")!.logoUrl);
    });
  });
});

describe("model-options-control", () => {
  type BadgeProps = ComponentProps<typeof ModelPresetBadge>;
  function OptionsBadge({ modelOptionsControl, ...props }: Omit<BadgeProps, "modelOptionsControl"> & {
    modelOptionsControl: Omit<NonNullable<BadgeProps["modelOptionsControl"]>, "thinkingPreset" | "setThinkingPreset">;
  }) {
    const [thinkingPreset, setThinkingPreset] = useState<string | null>(null);
    return <ModelPresetBadge {...props} modelOptionsControl={{ ...modelOptionsControl, thinkingPreset, setThinkingPreset }} />;
  }

  function Control({ fast = true, defaultEffort = "medium", efforts = ["low", "medium", "high", "ultra", "persistent"], onChange }: {
    fast?: boolean;
    efforts?: string[];
    defaultEffort?: string | null;
    onChange?: (value: SessionModelOptions) => void;
  }) {
    const [value, setValue] = useState<SessionModelOptions>({ reasoning_effort: null, codex_fast_mode: null });
    return <OptionsBadge label="Model" modelPreset="Model" isHero modelOptionsControl={{
      data: { value, efforts, effortsPending: false, capability: {
        reasoning_effort: { default: defaultEffort, values: efforts },
        ...(fast ? { codex_fast_mode: { default: true } } : {}),
      } },
      onChange(next) { setValue(next); onChange?.(next); },
    }} />;
  }

  function select(name: string) {
    fireEvent.click(screen.getByRole("option", { selected: true }));
    fireEvent.click(screen.getByRole("menuitemradio", { name }));
  }

  it("shows preset values without writing them and saves a reselected value explicitly", () => {
    const onChange = vi.fn();
    render(<Control onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    expect(screen.getByRole("option")).toHaveTextContent("Balanced");
    expect(screen.queryByTitle("Balanced")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fast" })).toHaveAttribute("aria-pressed", "true");
    expect(onChange).not.toHaveBeenCalled();
    select("Low (Light)");
    expect(screen.getByRole("option")).toHaveTextContent("Light");
    const fast = screen.getByRole("button", { name: "Fast" });
    fireEvent.click(fast);
    expect(fast).toHaveAttribute("aria-pressed", "false");
    select("Med (Balanced)");
    expect(onChange).toHaveBeenLastCalledWith({ reasoning_effort: "medium", codex_fast_mode: false });
  });

  it("lets the model choose the effort when no concrete preset value is known", () => {
    const onChange = vi.fn();
    render(<Control defaultEffort={null} fast={false} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    expect(screen.queryByRole("button", { name: "Fast" })).not.toBeInTheDocument();
    expect(screen.getByRole("option")).toHaveTextContent("Auto");
    select("High (Deep)");
    expect(screen.getByRole("option")).toHaveTextContent("Deep");
    select("Auto");
    expect(onChange).toHaveBeenLastCalledWith({ reasoning_effort: null, codex_fast_mode: null });
  });

  it("keeps provider modes and custom values alongside the scale, not on it", () => {
    const onChange = vi.fn();
    render(<Control defaultEffort="extended" onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("option"));
    expect(screen.getByRole("menuitemradio", { checked: true })).toHaveTextContent("extended");
    for (const name of ["extended", "Persistent", "Ultra"]) {
      expect(screen.getByRole("menuitemradio", { name })).not.toHaveClass("thinking-level");
    }
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Med (Balanced)" }));
    expect(screen.getByRole("option")).toHaveTextContent("Balanced");
    select("extended");
    expect(onChange).toHaveBeenLastCalledWith({ reasoning_effort: "extended", codex_fast_mode: null });
  });

  it("keeps a descending Grok catalog in increasing effort order without adding missing levels", () => {
    render(<Control efforts={["xhigh", "high", "low"]} defaultEffort="high" />);
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("option"));
    expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["Low", "High", "Extra"]);
  });

  it("distinguishes a provider's explicit auto value from inheriting the preset", () => {
    const onChange = vi.fn();
    render(<Control efforts={["auto", "low"]} defaultEffort={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    expect(screen.getByRole("option")).toHaveTextContent("Default");
    select("Auto");
    expect(onChange).toHaveBeenLastCalledWith({ reasoning_effort: "auto", codex_fast_mode: null });
    select("Default");
    expect(onChange).toHaveBeenLastCalledWith({ reasoning_effort: null, codex_fast_mode: null });
  });

  it("keeps an out-of-catalog preset selectable without claiming thinking is off", () => {
    render(<Control defaultEffort="none" />);
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    expect(screen.getByRole("option")).toHaveTextContent("none");
    fireEvent.click(screen.getByRole("option"));
    expect(screen.getByRole("menuitemradio", { checked: true })).toHaveAccessibleName("none");
    expect(screen.queryByText("Answers without extra thinking")).not.toBeInTheDocument();
  });

  it("keeps the popover open with a loading ring while efforts are pending and exposes retry UI on catalog failure", () => {
    const onRetryEfforts = vi.fn();
    const baseValue: SessionModelOptions = { reasoning_effort: null, codex_fast_mode: null };
    const { rerender } = render(
      <OptionsBadge
        label="Model"
        modelPreset="Model"
        isHero
        modelOptionsControl={{
          data: {
            value: baseValue,
            efforts: [],
            effortsPending: true,
            capability: { reasoning_effort: { default: "high", values: [] } },
          },
          onChange: vi.fn(),
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    const option = screen.getByRole("option", { selected: true });
    expect(option).toHaveAttribute("aria-busy", "true");
    expect(option.querySelector(".thinking-summary")).toHaveAttribute("data-pending", "true");
    expect(option.querySelector("svg")).not.toBeNull();
    fireEvent.click(option);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    rerender(
      <OptionsBadge
        label="Model"
        modelPreset="Model"
        isHero
        modelOptionsControl={{
          data: {
            value: baseValue,
            efforts: [],
            effortsPending: false,
            effortsFailed: true,
            onRetryEfforts,
            capability: { reasoning_effort: { default: "high", values: [] } },
          },
          onChange: vi.fn(),
        }}
      />,
    );
    expect(screen.getByRole("option", { selected: true }).querySelector(".thinking-summary")).toHaveAttribute("data-failed", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("Refresh failed. Click to retry");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryEfforts).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("renders visible Fast/Ultrafast pill labels and lets users configure reasoning effort for non-active models in one menu", () => {
    const onPresetChange = vi.fn();
    const onChange = vi.fn();
    const baseValue: SessionModelOptions = { reasoning_effort: null, codex_fast_mode: null };
    render(
      <OptionsBadge
        label="primary"
        modelPreset="primary"
        modelPresets={[
          { name: "primary", model: "openai/gpt-5.4", provider: "openai" },
          { name: "codex", model: "openai-codex/gpt-6.2-sol", provider: "openai_codex" },
        ]}
        onPresetChange={onPresetChange}
        isHero
        modelOptionsControl={{
          data: {
            value: baseValue,
            efforts: ["low", "medium", "high"],
            effortsPending: false,
            capability: {
              reasoning_effort: { default: "medium", values: ["low", "medium", "high"] },
              codex_fast_mode: { default: false, ultrafast_supported: true },
            },
          },
          getPresetData: (name) => name === "codex" ? {
            value: baseValue,
            efforts: ["low", "medium", "high", "xhigh"],
            effortsPending: false,
            capability: {
              reasoning_effort: { default: "low", values: ["low", "medium", "high", "xhigh"] },
            },
          } : null,
          onChange,
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "primary" }));
    const fastBtn = screen.getByRole("button", { name: "Fast" });
    const ultrafastBtn = screen.getByRole("button", { name: "Ultrafast" });
    expect(fastBtn).toHaveClass("h-7", "min-w-7");
    expect(fastBtn).toHaveTextContent("Fast");
    expect(ultrafastBtn).toHaveClass("h-7", "min-w-7");
    expect(ultrafastBtn).toHaveTextContent("Ultrafast");

    const codexThinkingBtn = screen.getByTestId("preset-thinking-trigger-codex");
    expect(codexThinkingBtn).toHaveAccessibleName("Thinking mode for codex");
    expect(codexThinkingBtn).toHaveTextContent("Light");
    fireEvent.click(codexThinkingBtn);
    expect(screen.getByText("codex")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High (Deep)" }));
    expect(onPresetChange).toHaveBeenCalledWith("codex", { reasoning_effort: "high", codex_fast_mode: null });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("model-preset-badge", () => {
  const presets = [
    { name: "zhipu", model: "glm-5", provider: "zhipu", contextWindowTokens: 1_000_000, reasoningEffort: "high" },
    { name: "codex", model: "openai-codex/gpt-5.5", provider: "openai_codex" },
  ];

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  describe("ModelPresetBadge setup tooltip", () => {
    it("keeps setup actionable without repeating its prompt in a tooltip across hero modes and localized prompts", async () => {
      for (const isHero of [true, false]) {
        cleanup();
        const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
        const onClick = vi.fn();
        render(
          <ModelPresetBadge
            label="Choose your AI"
            modelDetail="claude-opus-4-5"
            provider="anthropic"
            providerLabel="Anthropic"
            needsSetup
            onClick={onClick}
            isHero={isHero}
          />,
        );

        const trigger = screen.getByRole("button", { name: "Choose your AI" });
        await user.hover(trigger);
        expect(screen.queryByRole("tooltip"), `hero=${isHero}`).not.toBeInTheDocument();
        await user.unhover(trigger);
        fireEvent.keyDown(trigger, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
        fireEvent.focus(trigger);
        expect(screen.queryByRole("tooltip"), `hero=${isHero}`).not.toBeInTheDocument();
        await user.click(trigger);
        expect(onClick, `hero=${isHero}`).toHaveBeenCalledTimes(1);
      }

      cleanup();
      render(
        <ModelPresetBadge
          label="选择你的 AI"
          modelDetail="claude-opus-4-5"
          providerLabel="Anthropic"
          modelPresets={presets}
          needsSetup
          onClick={vi.fn()}
          isHero={false}
        />,
      );

      const localizedTrigger = screen.getByRole("button", { name: "选择你的 AI" });
      expect(localizedTrigger).toHaveTextContent("选择你的 AI");
      expect(localizedTrigger.querySelector("[data-fallback]")).toBeNull();
      fireEvent.focus(localizedTrigger);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });
  });

  describe("ModelPresetBadge selected preset tooltip", () => {
    it("keeps single-preset and implicit-default menus reachable without starting drag switching", async () => {
      for (const isHero of [true, false]) {
        cleanup();
        const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
        const onPresetChange = vi.fn();
        const onManageModels = vi.fn();
        render(
          <ModelPresetBadge
            label="deepseek-flash"
            modelPreset="deepseek-flash"
            modelDetail="deepseek/deepseek-v4-flash"
            modelPresets={[{ name: "deepseek-flash", provider: "deepseek" }]}
            onPresetChange={onPresetChange}
            onManageModels={onManageModels}
            isHero={isHero}
          />,
        );
        const trigger = screen.getByRole("button", { name: "deepseek-flash" });
        expect(trigger, `hero=${isHero}`).not.toHaveClass("cursor-grab");
        await user.tab();
        expect(trigger, `hero=${isHero}`).toHaveFocus();
        await user.keyboard("{Enter}");
        const selected = await screen.findByRole("option", { name: "deepseek-flash" });
        expect(selected, `hero=${isHero}`).toHaveAttribute("aria-selected", "true");
        expect(selected, `hero=${isHero}`).toHaveFocus();
        expect(screen.getAllByRole("option"), `hero=${isHero}`).toHaveLength(1);
        await user.click(selected);
        expect(onPresetChange, `hero=${isHero}`).not.toHaveBeenCalled();
        await user.click(trigger);
        await user.tab();
        expect(screen.getByRole("button", { name: "Manage presets" }), `hero=${isHero}`).toHaveFocus();
        await user.keyboard("{Enter}");
        expect(onManageModels, `hero=${isHero}`).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole("dialog"), `hero=${isHero}`).not.toBeInTheDocument();
      }

      cleanup();
      vi.useFakeTimers();
      try {
        render(<ModelPresetBadge label="only" modelPreset="only" onPresetChange={vi.fn()} onManageModels={vi.fn()} isHero />);
        const trigger = screen.getByRole("button", { name: "only" });
        fireEvent.pointerDown(trigger, { pointerId: 1, pointerType: "touch", clientY: 100 });
        act(() => vi.advanceTimersByTime(500));
        expect(screen.queryByTestId("composer-model-pill-viewport")).not.toBeInTheDocument();
        fireEvent.pointerUp(trigger, { pointerId: 1, pointerType: "touch", clientY: 100 });
        fireEvent.click(trigger);
        expect(screen.getByRole("button", { name: "Manage presets" })).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }

      cleanup();
      const onDefaultPresetChange = vi.fn();
      const onDefaultManageModels = vi.fn();
      render(<ModelPresetBadge label="deepseek-chat" provider="deepseek" onPresetChange={onDefaultPresetChange} onManageModels={onDefaultManageModels} isHero />);
      fireEvent.click(screen.getByRole("button", { name: "deepseek-chat" }));
      const current = screen.getByRole("option", { name: "deepseek-chat" });
      expect(current).toHaveAttribute("aria-selected", "true");
      fireEvent.click(current);
      expect(onDefaultPresetChange).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "deepseek-chat" }));
      fireEvent.click(screen.getByRole("button", { name: "Manage presets" }));
      expect(onDefaultManageModels).toHaveBeenCalledTimes(1);
    });

    it("shows selected preset tooltips on hover or focus and supports keyboard and pointer picker selection", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const onKeyboardPresetChange = vi.fn();
      render(<ModelPresetBadge label="zhipu" modelPreset="zhipu" modelPresets={presets} onPresetChange={onKeyboardPresetChange} isHero />);
      await user.click(screen.getByRole("button", { name: "zhipu" }));
      await user.keyboard("{ArrowDown}");
      expect(screen.getByRole("option", { name: "codex" })).toHaveFocus();
      expect(onKeyboardPresetChange).not.toHaveBeenCalled();
      await user.keyboard("{Enter}");
      expect(onKeyboardPresetChange).toHaveBeenCalledWith("codex");

      cleanup();
      const onHoverPresetChange = vi.fn();
      const { container } = render(
        <ModelPresetBadge
          label="zhipu"
          modelPreset="zhipu"
          modelDetail="glm-5"
          provider="zhipu"
          modelPresets={presets}
          onPresetChange={onHoverPresetChange}
          isHero={false}
        />,
      );

      const hoverTrigger = screen.getByRole("button", { name: "zhipu" });
      expect(container.querySelector("[title]")).toBeNull();
      await user.hover(hoverTrigger);
      const tooltip = await screen.findByRole("tooltip");
      expect(tooltip).toHaveTextContent("zhipu glm-5 1M high");
      expect(tooltip).not.toHaveTextContent("codex");
      await user.click(hoverTrigger);
      expect(await screen.findByRole("listbox")).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
      await user.click(screen.getByRole("option", { name: "codex" }));
      expect(onHoverPresetChange).toHaveBeenCalledWith("codex");

      cleanup();
      render(
        <ModelPresetBadge
          label="zhipu"
          modelDetail="glm-5"
          modelPresets={presets}
          isHero
        />,
      );
      const readonlyTrigger = screen.getByLabelText("zhipu");
      expect(readonlyTrigger).toHaveAttribute("tabindex", "0");
      fireEvent.focus(readonlyTrigger);
      expect(await screen.findByRole("tooltip")).toHaveTextContent(
        "zhipu glm-5",
      );
      fireEvent.keyDown(readonlyTrigger, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
    });
  });

  describe("ModelPresetBadge dismissal focus", () => {
    it("manages focus on outside click, Escape dismissal, and preset selection", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const onOutsideFocus = vi.fn();
      render(<><ModelPresetBadge label="zhipu" modelPreset="zhipu" modelPresets={presets}
        onPresetChange={vi.fn()} onRequestComposerFocus={onOutsideFocus} isHero /><input aria-label="Other field" /></>);
      await user.click(screen.getByRole("button", { name: "zhipu" }));
      const outside = screen.getByRole("textbox", { name: "Other field" });
      await user.click(outside);
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(outside).toHaveFocus();
      expect(onOutsideFocus).not.toHaveBeenCalled();

      cleanup();
      const onEscapeFocus = vi.fn();
      render(<ModelPresetBadge label="zhipu" modelPreset="zhipu" modelPresets={presets}
        onPresetChange={vi.fn()} onRequestComposerFocus={onEscapeFocus} isHero />);
      const trigger = screen.getByRole("button", { name: "zhipu" });
      await user.tab();
      await user.keyboard("{Enter}{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(onEscapeFocus).not.toHaveBeenCalled();

      cleanup();
      const onSelectFocus = vi.fn();
      render(<ModelPresetBadge label="zhipu" modelPreset="zhipu" modelPresets={presets}
        onPresetChange={vi.fn()} onRequestComposerFocus={onSelectFocus} isHero />);
      await user.click(screen.getByRole("button", { name: "zhipu" }));
      await user.click(screen.getByRole("option", { name: "codex" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(onSelectFocus).toHaveBeenCalledTimes(1);
    });

    it("ignores long-press vertical motion without accidental scrubbing and keeps badge focus on closed ArrowDown cycling", () => {
      vi.useFakeTimers();
      const onPresetChange = vi.fn();
      render(
        <ModelPresetBadge
          label="zhipu"
          modelPreset="zhipu"
          modelPresets={presets}
          onPresetChange={onPresetChange}
          isHero
        />,
      );
      const trigger = screen.getByRole("button", { name: "zhipu" });
      expect(trigger).not.toHaveClass("cursor-grab");
      fireEvent.pointerDown(trigger, { pointerId: 1, pointerType: "mouse", button: 0, clientY: 100 });
      act(() => vi.advanceTimersByTime(450));
      fireEvent.pointerMove(trigger, { pointerId: 1, pointerType: "mouse", clientY: 56 });
      fireEvent.pointerUp(trigger, { pointerId: 1, pointerType: "mouse", clientY: 56 });
      expect(onPresetChange).not.toHaveBeenCalled();
      expect(screen.queryByTestId("composer-model-pill-viewport")).not.toBeInTheDocument();
      fireEvent.click(trigger);
      expect(screen.getByRole("dialog", { name: "Switch model" })).toBeInTheDocument();

      cleanup();
      vi.useRealTimers();
      const onCycleChange = vi.fn();
      const onRequestComposerFocus = vi.fn();
      render(
        <ModelPresetBadge
          label="zhipu"
          modelPreset="zhipu"
          modelPresets={presets}
          onPresetChange={onCycleChange}
          onRequestComposerFocus={onRequestComposerFocus}
          isHero
        />,
      );
      const cycleTrigger = screen.getByRole("button", { name: "zhipu" });
      cycleTrigger.focus();
      fireEvent.keyDown(cycleTrigger, { key: "ArrowDown" });
      expect(onCycleChange).toHaveBeenCalledWith("codex");
      expect(onRequestComposerFocus).not.toHaveBeenCalled();
      expect(cycleTrigger).toHaveFocus();
    });
  });
});
