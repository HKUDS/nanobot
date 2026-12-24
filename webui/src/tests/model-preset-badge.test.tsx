import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ModelPresetBadge } from "@/components/thread/ModelPresetBadge";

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
      const user = userEvent.setup();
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
  it("shows usage notes as secondary text without replacing preset names or model details", async () => {
    for (const isHero of [true, false]) {
      cleanup();
      const onPresetChange = vi.fn();
      render(<ModelPresetBadge label="zhipu" modelPreset="zhipu"
        modelPresets={[
          { ...presets[0], description: "Long drafts & careful review" },
          { ...presets[1], description: "" },
        ]} onPresetChange={onPresetChange} isHero={isHero} />);
      const trigger = screen.getByRole("button", { name: "zhipu" });
      expect(trigger, `hero=${isHero}`).not.toHaveTextContent("Long drafts & careful review");
      fireEvent.click(trigger);
      const selected = await screen.findByRole("option", { name: "zhipu" });
      expect(selected, `hero=${isHero}`).toHaveAccessibleDescription("Long drafts & careful review");
      expect(within(selected).getByText("Long drafts & careful review")).toHaveClass("text-muted-foreground");
      expect(selected, `hero=${isHero}`).toHaveTextContent("glm-5");
      const other = screen.getByRole("option", { name: "codex" });
      expect(other, `hero=${isHero}`).toHaveTextContent("gpt-5.5");
      expect(other, `hero=${isHero}`).not.toHaveAttribute("aria-describedby");
      fireEvent.click(other);
      expect(onPresetChange, `hero=${isHero}`).toHaveBeenCalledTimes(1);
      expect(onPresetChange, `hero=${isHero}`).toHaveBeenCalledWith("codex");
    }
  });

  it("keeps single-preset and implicit-default menus reachable without starting drag switching", async () => {
    for (const isHero of [true, false]) {
      cleanup();
      const user = userEvent.setup();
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
    const user = userEvent.setup();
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
    const user = userEvent.setup();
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

  it("does not swallow the next click after a drag-out switch and keeps badge focus on closed ArrowDown cycling", () => {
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
    fireEvent.pointerDown(trigger, { pointerId: 1, pointerType: "mouse", button: 0, clientY: 100 });
    act(() => vi.advanceTimersByTime(400));
    fireEvent.pointerMove(trigger, { pointerId: 1, pointerType: "mouse", clientY: 56 });
    fireEvent.pointerUp(trigger, { pointerId: 1, pointerType: "mouse", clientY: 56 });
    expect(onPresetChange).toHaveBeenCalledWith("codex");
    act(() => vi.advanceTimersByTime(0));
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
