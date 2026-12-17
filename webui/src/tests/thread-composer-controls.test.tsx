import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { workspacePickerProps, resetComposerTest, rect } from "./thread-composer-fixtures";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ComposerUsagePopover } from "@/components/thread/ComposerUsagePopover";

const MODEL_PRESETS = [
  { name: "kimi", model: "moonshot/kimi-k2.5", provider: "moonshot" },
  { name: "dflash", model: "deepseek/deepseek-v4-flash", provider: "deepseek" },
  { name: "dspro", model: "deepseek/deepseek-v4-pro", provider: "deepseek" },
];

function renderPresetComposer(
  variant: "thread" | "hero" = "thread",
  onManageModels?: () => void,
) {
  const onPresetChange = vi.fn();
  render(
    <ThreadComposer
      onSend={vi.fn()}
      modelLabel="kimi"
      modelPreset="kimi"
      modelProvider="moonshot"
      modelPresets={MODEL_PRESETS}
      onModelPresetChange={onPresetChange}
      onManageModels={onManageModels}
      placeholder={variant === "hero" ? "Ask anything..." : "Type your message..."}
      variant={variant}
    />,
  );
  return {
    badge: screen.getByRole("button", { name: "kimi" }),
    onPresetChange,
  };
}

afterEach(resetComposerTest);

describe("ThreadComposer", () => {
  it("renders hero/thread composer styles and intrinsic model preset labels", () => {
    render(<ThreadComposer onSend={vi.fn()} modelLabel="claude-opus-4-5" placeholder="Ask anything..." variant="hero" />);
    expect(screen.getByText("claude-opus-4-5")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Search" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Thinking" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Deep research" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Voice input" })).not.toBeInTheDocument();
    const heroInput = screen.getByPlaceholderText("Ask anything...");
    expect(heroInput.className).toContain("min-h-[78px]");
    expect(heroInput.className).toContain("text-composer");
    expect(heroInput.className).toContain("pt-[27px]");
    fireEvent.change(heroInput, { target: { value: "1" } });
    expect(heroInput.className).toContain("pt-[27px]");
    expect(heroInput.parentElement?.parentElement?.className).toContain("max-w-[var(--composer-content-width,58rem)]");

    resetComposerTest();
    render(
      <ThreadComposer
        onSend={vi.fn()}
        modelLabel="gpt-5.6-sol"
        modelPreset="gpt-5-6-sol"
        modelProvider="openai_codex"
        modelPresets={[
          { name: "gpt-5-6-sol", model: "openai-codex/gpt-5.6-sol", provider: "openai_codex" },
          ...MODEL_PRESETS,
        ]}
        onModelPresetChange={vi.fn()}
        placeholder="Ask anything..."
        variant="hero"
      />,
    );
    const longBadge = screen.getByRole("button", { name: "gpt-5.6-sol" });
    expect(longBadge).toHaveClass("w-fit", "max-w-[min(18rem,44vw)]");
    expect(longBadge).not.toHaveClass("w-[5.75rem]");
    expect(screen.getByText("gpt-5.6-sol")).toBeInTheDocument();

    resetComposerTest();
    render(
      <ThreadComposer
        onSend={vi.fn()}
        modelLabel="gpt-4o"
        modelProvider="openai"
        modelProviderLabel="OpenAI"
        placeholder="Type your message..."
      />,
    );
    expect(screen.getByText("gpt-4o")).toBeInTheDocument();
    const modelPill = screen.getByText("gpt-4o").closest(".composer-model-pill");
    expect(modelPill).toHaveClass("font-medium", "text-foreground/70");
    expect(modelPill).not.toHaveClass("font-semibold");
    const providerLogo = screen.getByTestId("composer-model-logo-openai");
    expect(providerLogo).toBeInTheDocument();
    for (const className of ["border", "bg-background"]) {
      expect(providerLogo).not.toHaveClass(className);
    }
    const threadInput = screen.getByPlaceholderText("Type your message...");
    expect(threadInput.className).toContain("min-h-[50px]");
    expect(threadInput.className).toContain("text-composer");
    expect(threadInput.parentElement?.parentElement?.className).toContain("max-w-[var(--composer-content-width,49.5rem)]");
    expect(threadInput.parentElement?.parentElement?.className).toContain("rounded-panel");
    expect(threadInput.parentElement?.parentElement?.className).not.toContain("shadow-");
    expect(screen.getByRole("button", { name: "Send message" }).className).toContain("bg-foreground");
    expect(screen.queryByText(/Enter to send/)).not.toBeInTheDocument();
  });

  it("switches model presets via click picker, settings footer, long-press drag, and hero mode", async () => {
    const first = renderPresetComposer();
    expect(first.badge).toHaveClass("h-9", "w-fit");
    fireEvent.click(first.badge);
    const picker = screen.getByRole("dialog", { name: "Switch model" });
    expect(picker).toHaveClass("w-[min(18rem,calc(100vw-2rem))]");
    expect(first.badge).toHaveClass("w-fit");
    expect(first.badge.querySelector(".composer-model-pill")).not.toHaveClass("w-full");
    expect(within(picker).getAllByRole("option")).toHaveLength(3);
    expect(within(picker).getByRole("option", { name: "dflash" })).toHaveTextContent(/dflash\s*deepseek-v4-flash/);
    expect(within(picker).getByRole("option", { name: "kimi" })).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(within(picker).getByRole("option", { name: "kimi" }));
    fireEvent.click(within(picker).getByRole("option", { name: "dspro" }));
    expect(first.onPresetChange).toHaveBeenCalledWith("dspro");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(first.badge).toHaveClass("w-fit");

    resetComposerTest();
    const onManageModels = vi.fn();
    const managed = renderPresetComposer("thread", onManageModels);
    fireEvent.click(managed.badge);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Switch model" })).getByRole("button", { name: "Manage presets" }));
    expect(onManageModels).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    resetComposerTest();
    vi.useFakeTimers();
    const drag = renderPresetComposer();
    fireEvent.pointerDown(drag.badge, { pointerId: 1, pointerType: "touch", clientY: 100 });
    act(() => vi.advanceTimersByTime(400));
    expect(screen.getByTestId("composer-model-pill-viewport")).toBeInTheDocument();
    expect(screen.getByTestId("composer-model-pill-layout")).toHaveClass("invisible");
    expect(screen.getByTestId("composer-model-pill-track")).not.toHaveClass("transition-transform");
    fireEvent.pointerMove(drag.badge, { pointerId: 1, pointerType: "touch", clientY: 56 });
    fireEvent.pointerUp(drag.badge, { pointerId: 1, pointerType: "touch", clientY: 56 });
    expect(drag.onPresetChange).toHaveBeenCalledWith("dflash");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    resetComposerTest();
    const hero = renderPresetComposer("hero");
    expect(hero.badge).toHaveClass("h-8");
    fireEvent.click(hero.badge);
    fireEvent.click(screen.getByRole("option", { name: "dflash" }));
    expect(hero.onPresetChange).toHaveBeenCalledWith("dflash");
  });

  it("displays context meter tooltip, graph snapshot replay, and optional cache hit metrics", async () => {
    render(
      <ComposerUsagePopover context={{ contextTokens: 74_900, contextWindowTokens: 1_000_000 }} rounds={[]}>
        {(renderContextUsage) => <ThreadComposer
          onSend={vi.fn()} modelLabel="gpt-5.6-sol" modelPreset="gpt-5-6-sol"
          modelProvider="openai_codex" renderContextUsage={renderContextUsage} placeholder="Ask anything..."
        />}
      </ComposerUsagePopover>,
    );
    const context = screen.getByTestId("composer-context-usage");
    expect(context).toHaveClass("size-5", "rounded-full");
    expect(context).not.toHaveTextContent("Context 74.9K / 1M");
    expect(screen.getByTestId("composer-context-meter")).toBeInTheDocument();
    expect(context).toHaveAccessibleName("Context 7%. Open context usage");
    fireEvent.focus(context);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Context 7%");
    expect(tooltip.parentElement).not.toHaveTextContent("Available");

    resetComposerTest();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      setTransform: vi.fn(), clearRect: vi.fn(), setLineDash: vi.fn(), beginPath: vi.fn(),
      moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), arc: vi.fn(), fill: vi.fn(),
      roundRect: vi.fn(), fillText: vi.fn(), measureText: (text: string) => ({ width: text.length * 6 }),
    } as unknown as CanvasRenderingContext2D);
    render(<ComposerUsagePopover context={{ contextTokens: 200, contextWindowTokens: 1000 }} rounds={[]}
      snapshots={[
        { id: "first", contextWindowTokens: 1000, usage: { prompt_tokens: 100 }, graph: { nodes: [{ path: "/a.md", name: "a.md", state: "loaded", tokens: 40 }], edges: [] } },
        { id: "second", contextWindowTokens: 1000, usage: { prompt_tokens: 200 }, graph: { nodes: [{ path: "/b.md", name: "b.md", state: "loaded", tokens: 60 }], edges: [] } },
      ]}>
      {(renderContextUsage) => <ThreadComposer onSend={vi.fn()} renderContextUsage={renderContextUsage} />}
    </ComposerUsagePopover>);
    fireEvent.click(screen.getByTestId("composer-context-usage"));
    expect(await screen.findByRole("button", { name: "b.md" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "20");
    const replay = screen.getByRole("button", { name: "Play context history" });
    fireEvent.click(replay);
    expect(replay).toBeDisabled();
    expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "10");
    expect(await screen.findByRole("button", { name: "a.md" })).toBeInTheDocument();
    await waitFor(() => expect(replay).toBeEnabled(), { timeout: 2500 });
    expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "20");

    resetComposerTest();
    render(<ComposerUsagePopover context={{ contextTokens: 14700, contextWindowTokens: 200000 }}
      rounds={[{ inputTokens: 18000, cachedTokens: 12000 }, { inputTokens: 29400, cachedTokens: 26180 }]}>
      {(renderContextUsage) => <ThreadComposer onSend={vi.fn()} renderContextUsage={renderContextUsage} />}
    </ComposerUsagePopover>);
    fireEvent.click(screen.getByTestId("composer-context-usage"));
    const cacheMeter = screen.getByRole("progressbar", { name: "Context" });
    fireEvent.pointerEnter(cacheMeter.parentElement!.parentElement!);
    expect(screen.getByText("Cache hit rate")).toBeInTheDocument();
    expect(screen.getByText("89%")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Play context history" })).toBeDisabled();

    resetComposerTest();
    render(<ComposerUsagePopover context={{ contextTokens: 14700, contextWindowTokens: 200000 }} rounds={[{ inputTokens: 29400 }]}>
      {(renderContextUsage) => <ThreadComposer onSend={vi.fn()} renderContextUsage={renderContextUsage} />}
    </ComposerUsagePopover>);
    fireEvent.click(screen.getByTestId("composer-context-usage"));
    const noCacheMeter = screen.getByRole("progressbar", { name: "Context" });
    expect(noCacheMeter).toHaveAttribute("aria-valuenow", "7");
    fireEvent.pointerEnter(noCacheMeter.parentElement!.parentElement!);
    expect(screen.queryByText("Cache hit rate")).not.toBeInTheDocument();
  });

  it("adapts composer controls across narrow/desktop widths and mobile coarse-pointer layout", async () => {
    for (const variant of ["thread", "hero"] as const) {
      resetComposerTest();
      let width = 390;
      vi.stubGlobal("innerWidth", width);
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ width, height: 160 }));
      const onSend = vi.fn();
      const onWorkspaceScopeChange = vi.fn();
      const { container } = render(
        <ComposerUsagePopover context={{ contextTokens: 500, contextWindowTokens: 1000 }} rounds={[]}>
          {(renderContextUsage) => <ThreadComposer
            variant={variant} compactWhenIdle onSend={onSend} modelLabel="codex"
            workspaceScope={{ project_path: "/tmp/project", project_name: "project", access_mode: "full", restrict_to_workspace: false }}
            onWorkspaceScopeChange={onWorkspaceScopeChange} renderContextUsage={renderContextUsage}
          />}
        </ComposerUsagePopover>,
      );
      const form = container.querySelector("form")!;
      const input = screen.getByRole("textbox");
      const access = screen.getByRole("button", { name: "Workspace access mode: Full access" });
      const primary = container.querySelector(".thread-composer-footer-primary")!;
      const actions = container.querySelector(".thread-composer-footer-actions")!;
      expect(form, variant).toHaveAttribute("data-compact-controls", "true");
      expect(container.querySelector(".thread-composer-surface"), variant).not.toHaveAttribute("data-compact");
      expect(primary, variant).toContainElement(access);
      expect(container.querySelector(".thread-composer-meta"), variant).toBeNull();
      expect(actions, variant).toContainElement(screen.getByTestId("composer-context-usage"));
      expect(screen.getByTestId("composer-context-usage"), variant).toHaveTextContent("");
      expect(actions, variant).toContainElement(screen.getByLabelText("codex"));
      fireEvent.change(input, { target: { value: "keep this draft" } });

      width = 800;
      vi.stubGlobal("innerWidth", width);
      fireEvent(window, new Event("resize"));
      expect(form, variant).not.toHaveAttribute("data-compact-controls");
      expect(primary, variant).toContainElement(access);
      expect(screen.getByRole("textbox"), variant).toBe(input);
      expect(input, variant).toHaveValue("keep this draft");
      expect(actions, variant).toContainElement(screen.getByLabelText("codex"));
      expect(actions, variant).toContainElement(screen.getByTestId("composer-context-usage"));
      expect(screen.getAllByRole("button", { name: "Workspace access mode: Full access" }), variant).toHaveLength(1);

      width = 320;
      fireEvent(window, new Event("resize"));
      expect(form, variant).toHaveAttribute("data-compact-controls", "true");
      const meta = container.querySelector(".thread-composer-meta")!;
      expect(meta, variant).toContainElement(screen.getByTestId("composer-context-usage"));
      expect(within(meta as HTMLElement).getByText("Context 50%"), variant).toBeVisible();
      expect(input, variant).toHaveValue("keep this draft");
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(onSend, variant).toHaveBeenCalledWith("keep this draft", undefined, undefined));
      expect(onWorkspaceScopeChange, variant).not.toHaveBeenCalled();
    }

    // Transient CSS scale transforms shrink getBoundingClientRect() without changing layout width.
    resetComposerTest();
    vi.stubGlobal("innerWidth", 1280);
    vi.spyOn(HTMLFormElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ width: 300, height: 160 }));
    const scaled = render(
      <ComposerUsagePopover context={{ contextTokens: 500, contextWindowTokens: 1000 }} rounds={[]}>
        {(renderContextUsage) => <ThreadComposer onSend={vi.fn()} modelLabel="codex" renderContextUsage={renderContextUsage} />}
      </ComposerUsagePopover>,
    );
    expect(scaled.container.querySelector("form")).not.toHaveAttribute("data-compact-controls");
    expect(scaled.container.querySelector(".thread-composer-footer-actions")).toContainElement(screen.getByTestId("composer-context-usage"));
    expect(scaled.container.querySelector(".thread-composer-meta")).toBeNull();

    const user = userEvent.setup();
    for (const variant of ["thread", "hero"] as const) {
      resetComposerTest();
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: query === "(max-width: 639px)" || query.includes("pointer: coarse"),
        media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })));
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ width: 320, height: 160 }));
      const scope = { project_path: "/srv/workspace", project_name: "workspace", access_mode: "full" as const };
      const onWorkspaceScopeChange = vi.fn();
      const { container } = render(<ComposerUsagePopover context={{ contextTokens: 500, contextWindowTokens: 1000 }} rounds={[]}>
        {(renderContextUsage) => <ThreadComposer variant={variant} onSend={vi.fn()} workspaceScope={scope}
          workspaceDefaultScope={scope} {...workspacePickerProps(scope)} workspaceControls={{ can_change_project: true }}
          onWorkspaceScopeChange={onWorkspaceScopeChange} renderContextUsage={renderContextUsage} />}
      </ComposerUsagePopover>);
      const meta = container.querySelector(".thread-composer-meta")!;
      const workspace = screen.getByRole("button", { name: "Switch directory" });
      const access = screen.getByRole("button", { name: "Workspace access mode: Full access" });
      expect(container.querySelector(".thread-composer-surface")!.nextElementSibling, variant).toBe(meta);
      expect(meta.querySelector(".thread-composer-workspace-group"), variant).toContainElement(workspace);
      expect(meta, variant).toContainElement(access);
      const usage = screen.getByTestId("composer-context-usage");
      expect(meta, variant).toContainElement(usage);
      expect(usage, variant).toHaveTextContent(/^50%$/);
      expect(usage, variant).toHaveAccessibleName("Context 50%. Open context usage");
      expect(access.closest(".thread-composer-footer-primary"), variant).toBeNull();
      await user.click(access);
      await user.click(screen.getByRole("menuitemradio", { name: "Workspace only" }));
      expect(onWorkspaceScopeChange, variant).toHaveBeenCalledWith(expect.objectContaining({ access_mode: "restricted" }));
    }
  });

  it("opens narrow context usage as a modal bottom sheet, restores interaction on dismiss, and transitions to desktop sidebar on resize", async () => {
    const user = userEvent.setup();
    for (const dismissal of ["handle tap", "Escape"] as const) {
      resetComposerTest();
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ width: 390, height: 160 }));
      vi.stubGlobal("innerWidth", 390);
      const onSend = vi.fn();
      render(
        <ComposerUsagePopover context={{ contextTokens: 10000, contextWindowTokens: 200000 }}
          rounds={[{ inputTokens: 10000, cachedTokens: 8000 }]}>
          {(renderContextUsage) => <ThreadComposer onSend={onSend} renderContextUsage={renderContextUsage} />}
        </ComposerUsagePopover>,
      );
      const trigger = screen.getByTestId("composer-context-usage");
      await user.click(trigger);
      const sheet = screen.getByRole("dialog", { name: "Context usage" });
      expect(sheet, dismissal).toHaveClass("mt-auto", "h-[85%]");
      expect(sheet.contains(document.activeElement), dismissal).toBe(true);
      expect(within(sheet).getByRole("heading", { name: "Context usage" }), dismissal).toBeInTheDocument();
      expect(within(sheet).getByRole("progressbar", { name: "Context" }), dismissal).toHaveAttribute("aria-valuenow", "5");
      expect(within(sheet).getByRole("button", { name: "Play context history" }), dismissal).toBeDisabled();
      expect(document.body, dismissal).toHaveStyle({ pointerEvents: "none" });

      if (dismissal === "Escape") await user.keyboard("{Escape}");
      else await user.click(within(sheet).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog"), dismissal).not.toBeInTheDocument());
      expect(document.body, dismissal).not.toHaveStyle({ pointerEvents: "none" });
      expect(trigger, dismissal).toHaveFocus();
      await user.type(screen.getByRole("textbox"), "still works");
      await user.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, dismissal).toHaveBeenCalledWith("still works", undefined, undefined);
    }

    resetComposerTest();
    let width = 390;
    vi.stubGlobal("innerWidth", width);
    vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ width, height: 160 }));
    render(<ComposerUsagePopover context={{ contextTokens: 500, contextWindowTokens: 1000 }} rounds={[]}>
      {(renderContextUsage) => <ThreadComposer onSend={vi.fn()} renderContextUsage={renderContextUsage} />}
    </ComposerUsagePopover>);
    await user.click(screen.getByTestId("composer-context-usage"));
    expect(screen.getByRole("dialog")).toHaveClass("mt-auto");
    width = 800;
    vi.stubGlobal("innerWidth", width);
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.body).not.toHaveStyle({ pointerEvents: "none" });
    expect(screen.getByRole("complementary", { name: "Context usage" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "50");
  });
});
