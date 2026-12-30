import { act, fireEvent, render, screen, waitFor, within, createEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMANDS, CLI_APPS, resetComposerTest, rect, workspacePickerProps, stubCoarsePointer } from "./thread-composer-fixtures";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import userEvent from "@testing-library/user-event";
import { ComposerUsagePopover } from "@/components/thread/ComposerUsagePopover";
import { ToastProvider } from "@/components/ui/toast";
import { ComposerDraftStore } from "@/lib/composer-draft";
import type { SlashCommand } from "@/lib/types";

function stubVisualViewport({
  height,
  offsetTop = 0,
}: {
  height: number;
  offsetTop?: number;
}) {
  const target = new EventTarget();
  vi.stubGlobal("visualViewport", {
    width: 390,
    height,
    offsetTop,
    offsetLeft: 0,
    pageTop: offsetTop,
    pageLeft: 0,
    scale: 1,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  } as unknown as VisualViewport);
}

afterEach(resetComposerTest);

describe("ThreadComposer", () => {
  it("opens slash command palette, ranks recents/stop/current status, scrolls selection, and dismisses outside", async () => {
    const onSend = vi.fn();
    render(
      <div>
        <button type="button">outside</button>
        <ThreadComposer onSend={onSend} placeholder="Type your message..." slashCommands={COMMANDS} />
      </div>,
    );
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "/" } });
    const palette = screen.getByRole("listbox", { name: "Slash commands" });
    expect(palette).toBeInTheDocument();
    expect(palette).toHaveStyle({ maxHeight: "288px" });
    expect(screen.queryByRole("option", { name: /\/stop/i })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/inspect/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.pointerDown(screen.getByRole("button", { name: "outside" }));
    expect(screen.queryByRole("listbox", { name: "Slash commands" })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "" } });
    fireEvent.change(input, { target: { value: "/" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("/inspect ");
    expect(screen.getByTestId("composer-slash-command")).toHaveTextContent("/inspect");
    expect(input.previousElementSibling?.textContent).toBe("/inspect ");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox", { name: "Slash commands" })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "/inspect 42" } });
    expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("/inspect 42", undefined, { sideChannel: true });
    onSend.mockClear();

    fireEvent.change(input, { target: { value: "/sto" } });
    expect(screen.getByRole("option", { name: /\/stop/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("/stop");
    expect(onSend).not.toHaveBeenCalled();

    resetComposerTest();
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Type your message..." modelLabel="deepseek-v4-pro"
        slashCommands={[
          { command: "/model", title: "Switch model preset", description: "Show or switch the active model preset.", icon: "brain", argHint: "[preset]", lifecycle: "side_channel", acceptsArgs: true },
          COMMANDS[1],
        ]}
      />,
    );
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
    expect(screen.getByRole("option", { name: /Model deepseek-v4-pro/i })).toBeInTheDocument();
    expect(screen.getByText("Current")).toBeInTheDocument();
    expect(screen.getByText("/model [preset]")).toBeInTheDocument();

    resetComposerTest();
    const user = userEvent.setup();
    const onStop = vi.fn();
    render(<ThreadComposer onSend={onSend} onStop={onStop} isStreaming slashCommands={COMMANDS} />);
    const streamInput = screen.getByLabelText("Message input");
    for (const value of ["/", "/sto", "/stop"]) {
      for (const shift of [false, true]) {
        await user.clear(streamInput);
        await user.type(streamInput, value);
        expect(screen.getByRole("option", { name: /Stop task/i })).toHaveAttribute("aria-selected", "true");
        await user.tab({ shift });
        expect(onStop, value).not.toHaveBeenCalled();
        expect(onSend, value).not.toHaveBeenCalled();
        expect(streamInput).toHaveValue(shift ? value : "/stop");
        expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
        if (!shift && value !== "/stop") {
          expect(streamInput).toHaveFocus();
          await user.tab();
        }
        expect(streamInput).not.toHaveFocus();
      }
    }

    fireEvent.change(streamInput, { target: { value: "/" } });
    expect(screen.getByRole("option", { name: /Stop task/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(streamInput, { key: "Enter" });
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(streamInput).toHaveValue("");
    fireEvent.change(streamInput, { target: { value: "/sto" } });
    fireEvent.click(screen.getByRole("option", { name: /Stop task/i }));
    expect(onStop).toHaveBeenCalledTimes(2);
    expect(streamInput).toHaveValue("");
    expect(window.localStorage.getItem("nanobot.webui.slashCommandRecents")).toBeNull();

    resetComposerTest();
    window.localStorage.setItem("nanobot.webui.slashCommandRecents", JSON.stringify(["/inspect"]));
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." slashCommands={COMMANDS} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
    expect(screen.getByRole("option", { name: /\/inspect/i })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Recent")).toBeInTheDocument();

    resetComposerTest();
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      render(
        <ThreadComposer
          onSend={vi.fn()} placeholder="Type your message..."
          slashCommands={Array.from({ length: 8 }, (_, index) => ({
            command: `/cmd-${index}`, title: `Command ${index}`, description: `Description ${index}`,
            icon: "activity", lifecycle: "side_channel", acceptsArgs: false,
          }))}
        />,
      );
      const scrollInput = screen.getByLabelText("Message input");
      fireEvent.change(scrollInput, { target: { value: "/" } });
      scrollIntoView.mockClear();
      fireEvent.keyDown(scrollInput, { key: "ArrowDown" });
      fireEvent.keyDown(scrollInput, { key: "ArrowDown" });
      expect(screen.getByRole("option", { name: /\/cmd-2/i })).toHaveAttribute("aria-selected", "true");
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("highlights slash, skill, and leading bang references with native copy/cut/undo and IME mirroring", () => {
    const onSlashSend = vi.fn();
    render(<ThreadComposer onSend={onSlashSend} slashCommands={COMMANDS} />);
    const slashInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    const slashText = "/inspect $workflow 中文 English";
    fireEvent.change(slashInput, { target: { value: slashText, selectionStart: slashText.length } });
    const command = screen.getByTestId("composer-slash-command");
    const skill = screen.getByTestId("composer-skill-reference-workflow");
    expect(command).toHaveTextContent("/inspect");
    expect(command.className).toBe(skill.className);
    expect(command.getAttribute("style")).toBe(skill.getAttribute("style"));
    expect(slashInput.previousElementSibling).toHaveAttribute("aria-hidden", "true");
    expect(slashInput.previousElementSibling?.textContent).toBe(slashText);
    slashInput.setSelectionRange(1, 4);
    const setSlashData = vi.fn();
    fireEvent.copy(slashInput, { clipboardData: { setData: setSlashData } });
    expect(setSlashData).toHaveBeenCalledWith("text/plain", "ins");
    fireEvent.cut(slashInput, { clipboardData: { setData: setSlashData } });
    expect(slashInput).toHaveValue("/pect $workflow 中文 English");
    expect(screen.queryByTestId("composer-slash-command")).not.toBeInTheDocument();
    fireEvent.keyDown(slashInput, { key: "z", ctrlKey: true });
    expect(slashInput).toHaveValue(slashText);
    expect(slashInput.selectionStart).toBe(1);
    expect(slashInput.selectionEnd).toBe(4);
    expect(screen.getByTestId("composer-slash-command")).toHaveTextContent("/inspect");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSlashSend).toHaveBeenCalledWith(slashText, undefined, { sideChannel: true });

    resetComposerTest();
    const onSkillSend = vi.fn();
    render(<ThreadComposer onSend={onSkillSend} />);
    const skillInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    const skillText = "like $workflow 与 $skill-creator，$";
    fireEvent.change(skillInput, { target: { value: skillText, selectionStart: skillText.length } });
    expect(screen.getByTestId("composer-skill-reference-workflow")).toHaveTextContent(/^\$workflow$/);
    expect(screen.getByTestId("composer-skill-reference-skill-creator")).toHaveTextContent(/^\$skill-creator$/);
    expect(skillInput).toHaveValue(skillText);
    expect(skillInput.previousElementSibling).toHaveAttribute("aria-hidden", "true");
    expect(skillInput.previousElementSibling?.textContent).toBe(skillText);
    const start = skillText.indexOf("workflow") + 1;
    const end = start + 4;
    skillInput.setSelectionRange(start, end);
    const setSkillData = vi.fn();
    fireEvent.copy(skillInput, { clipboardData: { setData: setSkillData } });
    expect(setSkillData).toHaveBeenCalledWith("text/plain", skillText.slice(start, end));
    fireEvent.cut(skillInput, { clipboardData: { setData: setSkillData } });
    expect(skillInput).toHaveValue(skillText.slice(0, start) + skillText.slice(end));
    fireEvent.keyDown(skillInput, { key: "z", ctrlKey: true });
    expect(skillInput).toHaveValue(skillText);
    expect(skillInput.selectionStart).toBe(start);
    expect(skillInput.selectionEnd).toBe(end);
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSkillSend).toHaveBeenCalledWith(skillText, undefined, undefined);

    resetComposerTest();
    const onBangSend = vi.fn();
    render(<ThreadComposer onSend={onBangSend} />);
    const bangInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(bangInput, { target: { value: "$workflow " } });
    const referenceColor = screen.getByTestId("composer-skill-reference-workflow").style.color;
    const bangCmd = '  !echo "hello! $workflow @typography"\nWrite-Output done';
    fireEvent.change(bangInput, { target: { value: bangCmd } });
    const bang = screen.getByTestId("composer-shell-prefix");
    expect(bang).toHaveTextContent(/^!$/);
    expect(bang.style.color).toBe(referenceColor);
    expect(bangInput.previousElementSibling).toHaveAttribute("aria-hidden", "true");
    expect(bangInput.previousElementSibling?.textContent).toBe(bangCmd);
    expect(bangInput).toHaveValue(bangCmd);
    fireEvent.keyDown(bangInput, { key: "Enter" });
    expect(onBangSend).toHaveBeenCalledWith(bangCmd.trim(), undefined, { sideChannel: true, userShell: true });

    for (const prefix of ["", "/inspect "] as const) {
      resetComposerTest();
      const onImeSend = vi.fn();
      render(<ThreadComposer onSend={onImeSend} slashCommands={COMMANDS} />);
      const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: `${prefix}$workflow ` } });
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: `${prefix}$workflow zhong` } });
      if (prefix) expect(screen.getByTestId("composer-slash-command"), prefix).toHaveTextContent("/inspect");
      expect(screen.getByTestId("composer-skill-reference-workflow"), prefix).toHaveTextContent(/^\$workflow$/);
      expect(input.previousElementSibling?.textContent, prefix).toBe(input.value);
      expect(input.previousElementSibling, prefix).toHaveClass("z-20");
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      expect(onImeSend, prefix).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: `${prefix}$workflow 中` } });
      fireEvent.compositionEnd(input, { data: "中" });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onImeSend, prefix).toHaveBeenCalledWith(`${prefix}$workflow 中`, undefined, prefix ? { sideChannel: true } : undefined);
    }
  });

  it("opens, ranks, groups, and recalls skills from $ triggers", () => {
    const skillName = "arxiv-intelligence-filter";
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Type your message..."
        skills={[
          { name: skillName, description: "Fetch and summarize the latest AI research papers every day", source: "builtin", enabled: true, available: true },
          { name: "arxiv-disabled", description: "Disabled research workflow", source: "builtin", enabled: false, available: true },
          { name: "arxiv-unavailable", description: "Unavailable research workflow", source: "builtin", enabled: true, available: false },
        ]}
        slashCommands={COMMANDS}
      />,
    );
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "/git", selectionStart: 4 } });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "please use $arxiv", selectionStart: 17 } });
    const palette = screen.getByRole("listbox", { name: "Skills" });
    const option = within(palette).getByRole("option", { name: new RegExp(skillName, "i") });
    const name = option.querySelector("[data-palette-skill-name]");
    expect(name).toHaveTextContent(skillName);
    expect(name).not.toHaveClass("truncate");
    expect(within(palette).queryByText("arxiv-disabled")).not.toBeInTheDocument();
    expect(within(palette).queryByText("arxiv-unavailable")).not.toBeInTheDocument();
    expect(within(palette).queryByText("/model")).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input).toHaveValue(`please use $${skillName} `);
    expect(screen.getByTestId(`composer-skill-reference-${skillName}`)).toHaveTextContent(`$${skillName}`);

    resetComposerTest();
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Type your message..."
        skills={[
          { name: "skill-creator", description: "Create or update AgentSkills", source: "builtin", available: true },
          { name: "setup-update", description: "Configure upgrades", source: "builtin", available: true },
          { name: "upload-files", description: "Transfer local files", source: "builtin", available: true },
          { name: "up", description: "Exact match", source: "workspace", available: true },
        ]}
      />,
    );
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "$up", selectionStart: 3 } });
    const rankOptions = within(screen.getByRole("listbox", { name: "Skills" })).getAllByRole("option");
    expect(rankOptions).toHaveLength(4);
    expect(rankOptions[0]).toHaveTextContent("$up");
    expect(rankOptions[0]).toHaveTextContent("Custom");
    expect(rankOptions[1]).toHaveTextContent("$upload-files");
    expect(rankOptions[2]).toHaveTextContent("$setup-update");
    expect(rankOptions[3]).toHaveTextContent("$skill-creator");

    resetComposerTest();
    const mixedSkills = [
      ...Array.from({ length: 8 }, (_, index) => ({
        name: `skill-${index}`, description: `Skill ${index}`, source: "builtin", available: true,
      })),
      { name: "workspace-deploy", description: "Deploy workspace build", source: "workspace", available: true },
    ];
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." skills={mixedSkills} />);
    const groupInput = screen.getByLabelText("Message input");
    fireEvent.change(groupInput, { target: { value: "$skill-7", selectionStart: 8 } });
    fireEvent.keyDown(groupInput, { key: "Tab" });
    fireEvent.change(groupInput, { target: { value: "$", selectionStart: 1 } });
    const groupPalette = screen.getByRole("listbox", { name: "Skills" });
    expect(within(groupPalette).getByRole("group", { name: "Recent" })).toBeInTheDocument();
    expect(within(groupPalette).getByRole("group", { name: "Custom" })).toBeInTheDocument();
    expect(within(groupPalette).getByRole("group", { name: "Built-in" })).toBeInTheDocument();
    const groupOptions = within(groupPalette).getAllByRole("option");
    expect(groupOptions).toHaveLength(9);
    expect(groupOptions[0]).toHaveTextContent("$skill-7");
    expect(groupOptions[1]).toHaveTextContent("$workspace-deploy");
  });

  it("positions suggestion palettes across downward hero, visualViewport keyboard, iOS pan, short landscape, and pinch zoom", async () => {
    vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ top: 40, bottom: 160, width: 800, height: 120 }));
    Object.defineProperty(window, "innerHeight", { value: 330, configurable: true });
    render(<ThreadComposer onSend={vi.fn()} placeholder="Ask anything..." slashCommands={COMMANDS} variant="hero" />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
    await waitFor(() => {
      const palette = screen.getByRole("listbox", { name: "Slash commands" });
      expect(palette.className).toContain("top-full");
      expect(palette).toHaveStyle({ maxHeight: "162px" });
    });

    resetComposerTest();
    vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ top: 120, bottom: 220, width: 390, height: 100 }));
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    stubVisualViewport({ height: 300 });
    render(<ThreadComposer onSend={vi.fn()} placeholder="Ask anything..." slashCommands={COMMANDS} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
    await waitFor(() => {
      const palette = screen.getByRole("listbox", { name: "Slash commands" });
      expect(palette.className).toContain("bottom-full");
      expect(palette).toHaveStyle({ maxHeight: "112px" });
    });

    for (const trigger of ["/", "@"] as const) {
      resetComposerTest();
      stubVisualViewport({ height: 396, offsetTop: 350 });
      let formTop = 274;
      let frameHeight = 396;
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ top: formTop, width: 388, height: 112 }));
      vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ top: 0, width: 420, height: frameHeight }));
      render(<div id="root" className="visual-viewport" style={{ overflowY: "hidden" }}><ThreadComposer onSend={vi.fn()} slashCommands={COMMANDS} cliApps={CLI_APPS} /></div>);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: trigger, selectionStart: 1 } });
      const palette = screen.getByRole("listbox");
      expect(palette, trigger).toHaveClass("bottom-full");
      expect(palette, trigger).toHaveStyle({ maxHeight: "266px" });
      formTop = 620;
      frameHeight = 746;
      Object.assign(window.visualViewport!, { height: 746, offsetTop: 0 });
      act(() => window.visualViewport!.dispatchEvent(new Event("resize")));
      expect(palette, trigger).toHaveStyle({ maxHeight: "288px" });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(screen.queryByRole("listbox"), trigger).not.toBeInTheDocument();
      expect(input, trigger).not.toHaveValue(trigger);
    }

    for (const trigger of ["/", "@"] as const) {
      resetComposerTest();
      stubVisualViewport({ height: 128, offsetTop: 208 });
      let landscape = true;
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ top: landscape ? 44 : 274, width: landscape ? 744 : 388, height: 112 }));
      vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLDivElement) {
        return this.id === "root"
          ? rect({ top: 0, width: landscape ? 776 : 420, height: landscape ? 128 : 396 })
          : rect({ top: landscape ? 44 : 0, width: landscape ? 776 : 420, height: landscape ? 84 : 396 });
      });
      const onSend = vi.fn();
      render(
        <div id="root" className="visual-viewport short-visual-viewport" style={{ overflowY: "hidden" }}>
          <div style={{ overflowY: "auto" }}><ThreadComposer onSend={onSend} slashCommands={COMMANDS} cliApps={CLI_APPS} /></div>
        </div>,
      );
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: trigger, selectionStart: 1 } });
      const palette = screen.getByRole("listbox");
      expect(palette, trigger).toHaveClass("col-start-2");
      expect(palette, trigger).not.toHaveClass("absolute");
      expect(palette, trigger).toHaveStyle({ maxHeight: "84px" });
      expect(input.closest("form"), trigger).toHaveAttribute("data-palette-beside", "true");
      landscape = false;
      document.getElementById("root")!.classList.remove("short-visual-viewport");
      Object.assign(window.visualViewport!, { height: 396, offsetTop: 350 });
      act(() => window.visualViewport!.dispatchEvent(new Event("resize")));
      expect(palette, trigger).toHaveClass("bottom-full");
      expect(palette, trigger).toHaveStyle({ maxHeight: "266px" });
      expect(input, trigger).toHaveValue(trigger);
      fireEvent.click(screen.getAllByRole("option")[0]!);
      expect(screen.queryByRole("listbox"), trigger).not.toBeInTheDocument();
      expect(input.closest("form"), trigger).not.toHaveAttribute("data-palette-beside");
      expect(onSend, trigger).not.toHaveBeenCalled();
    }

    for (const zoomed of [false, true]) {
      resetComposerTest();
      stubVisualViewport({ height: 300, offsetTop: 100 });
      if (zoomed) Object.assign(window.visualViewport!, { scale: 2 });
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ top: 220, width: 390, height: 100 }));
      render(<div id="root" className={zoomed ? "visual-viewport" : undefined}><ThreadComposer onSend={vi.fn()} slashCommands={COMMANDS} /></div>);
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
      expect(screen.getByRole("listbox"), `zoomed=${zoomed}`).toHaveStyle({ maxHeight: "112px" });
      expect(screen.getByRole("listbox"), `zoomed=${zoomed}`).toHaveClass("bottom-full");
    }
  });
});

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

describe("ThreadComposer", () => {
  it("renders hero/thread composer styles and intrinsic model preset labels", () => {
    render(<ThreadComposer onSend={vi.fn()} modelLabel="claude-opus-4-5" placeholder="Ask anything..." variant="hero" />);
    expect(screen.getByText("claude-opus-4-5")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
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
    expect(screen.getByTestId("composer-context-meter")).toBeInTheDocument();
    expect(context).toHaveAccessibleName("Context 7%. Open context usage");
    fireEvent.focus(context);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Context 7%");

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
    expect(await screen.findByRole("button", { name: /\/b\.md/ })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "20");
    const replay = screen.getByRole("button", { name: "Play context history" });
    fireEvent.click(replay);
    expect(replay).toBeDisabled();
    expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "10");
    expect(await screen.findByRole("button", { name: /\/a\.md/ })).toBeInTheDocument();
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
            variant={variant} onSend={onSend} modelLabel="codex"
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

describe("ThreadComposer", () => {
  it("locks rejected async sends, handles coarse vs precision Enter behavior, and dismisses touch keyboard", async () => {
    let resolveSend!: (accepted: boolean) => void;
    const onAsyncSend = vi.fn(() => new Promise<boolean>((resolve) => { resolveSend = resolve; }));
    render(<ThreadComposer onSend={onAsyncSend} placeholder="Type your message..." />);
    const asyncInput = screen.getByLabelText("Message input");
    expect(asyncInput).not.toHaveAttribute("enterkeyhint");
    fireEvent.change(asyncInput, { target: { value: "keep this pending draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(asyncInput).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    await act(async () => resolveSend(false));
    await waitFor(() => expect(asyncInput).toBeEnabled());
    expect(asyncInput).toHaveValue("keep this pending draft");

    resetComposerTest();
    const onDesktopSend = vi.fn();
    render(<ThreadComposer onSend={onDesktopSend} placeholder="Type your message..." />);
    const desktopInput = screen.getByLabelText("Message input");
    fireEvent.change(desktopInput, { target: { value: "desktop message" } });
    fireEvent.keyDown(desktopInput, { key: "Enter" });
    expect(onDesktopSend).toHaveBeenCalledWith("desktop message", undefined, undefined);

    resetComposerTest();
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query === "(hover: none) and (pointer: coarse)",
      media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const onTouchSend = vi.fn();
    render(<ThreadComposer onSend={onTouchSend} placeholder="Type your message..." />);
    const touchInput = screen.getByLabelText("Message input");
    await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
    expect(touchInput).not.toHaveFocus();
    touchInput.focus();
    expect(touchInput).toHaveFocus();
    fireEvent.change(touchInput, { target: { value: "hello from mobile" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
    expect(onTouchSend).toHaveBeenCalledWith("hello from mobile", undefined, undefined);
    expect(touchInput).toHaveValue("");
    expect(touchInput).not.toHaveFocus();

    resetComposerTest();
    stubCoarsePointer();
    const onCoarseSend = vi.fn();
    render(<ThreadComposer onSend={onCoarseSend} placeholder="Type your message..." slashCommands={COMMANDS} />);
    const coarseInput = screen.getByLabelText("Message input");
    expect(coarseInput).toHaveAttribute("enterkeyhint", "enter");
    fireEvent.change(coarseInput, { target: { value: "line one" } });
    const keyEvent = createEvent.keyDown(coarseInput, { key: "Enter" });
    fireEvent(coarseInput, keyEvent);
    expect(keyEvent.defaultPrevented).toBe(false);
    expect(onCoarseSend).not.toHaveBeenCalled();

    fireEvent.change(coarseInput, { target: { value: "/" } });
    expect(screen.getByRole("option", { name: /\/inspect/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(coarseInput, { key: "Enter" });
    expect(coarseInput).toHaveValue("/inspect ");
    expect(onCoarseSend).not.toHaveBeenCalled();
  });

  it("handles quoted context send/removal and defers fallback textarea autosizing until IME commits", async () => {
    const onSend = vi.fn();
    const onQuotedContextChange = vi.fn();
    render(
      <ThreadComposer
        onSend={onSend}
        placeholder="Type your message..."
        quotedContext="selected answer excerpt"
        focusRequest={1}
        onQuotedContextChange={onQuotedContextChange}
      />,
    );
    const input = screen.getByLabelText("Message input");
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByLabelText("Quoted context")).toHaveTextContent("selected answer excerpt");
    fireEvent.change(input, { target: { value: "What does this mean?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("What does this mean?", undefined, { quotedContext: "selected answer excerpt" });
    expect(onQuotedContextChange).toHaveBeenCalledWith(null);

    resetComposerTest();
    const passages = ["First\n\nparagraph", "Second", "Third", "Fourth"].map(text => ({ text }));
    render(<ThreadComposer quotedContext={passages} onSend={onSend} />);
    const toggle = screen.getByRole("button", { name: "Quotes (4)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(screen.getByLabelText("Quoted context")).toHaveTextContent("[4]Fourth");
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "Compare [1] and [4]" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenLastCalledWith("Compare [1] and [4]", undefined, {
      quotedContext: "[1] First\n\nparagraph\n\n[2] Second\n\n[3] Third\n\n[4] Fourth",
    });

    resetComposerTest();
    const onRemoveQuote = vi.fn();
    render(
      <ThreadComposer
        onSend={vi.fn()}
        placeholder="Type your message..."
        quotedContext="selected answer excerpt"
        onQuotedContextChange={onRemoveQuote}
      />,
    );
    const draftInput = screen.getByLabelText("Message input");
    fireEvent.change(draftInput, { target: { value: "keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    expect(onRemoveQuote).toHaveBeenCalledWith(null);
    expect(draftInput).toHaveValue("keep this draft");

    resetComposerTest();
    vi.stubGlobal("CSS", Object.assign(Object.create(CSS), { supports: () => false }));
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." />);
    const imeInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    Object.defineProperty(imeInput, "scrollHeight", { configurable: true, value: 120 });
    imeInput.style.height = "50px";
    fireEvent.input(imeInput, { target: { value: "zhongwen" }, isComposing: true });
    expect(imeInput.style.height).toBe("50px");
    fireEvent.input(imeInput, { target: { value: "中文" }, isComposing: false });
    expect(imeInput.style.height).toBe("120px");
  });

  it("handles bang shell commands across unconfigured model, active turns, literal args, rejection, attachments, and quotes", async () => {
    for (const command of ["!pwd", "  ! pwd  ", "!Write-Output first\nWrite-Output second", "!"]) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} modelNeedsSetup />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: command } });
      fireEvent.click(screen.getByRole("button", { name: "Run Shell command" }));
      expect(onSend, command).toHaveBeenCalledWith(command.trim(), undefined, { sideChannel: true, userShell: true });
      expect(input, command).toHaveValue("");
    }

    resetComposerTest();
    const onActiveSend = vi.fn();
    const onActiveStop = vi.fn();
    const activeView = render(<ThreadComposer onSend={onActiveSend} onStop={onActiveStop} isStreaming />);
    const activeInput = screen.getByLabelText("Message input");
    fireEvent.change(activeInput, { target: { value: "waiting guidance" } });
    fireEvent.keyDown(activeInput, { key: "Enter" });
    fireEvent.change(activeInput, { target: { value: "!pwd" } });
    fireEvent.keyDown(activeInput, { key: "Enter" });
    expect(onActiveSend).toHaveBeenCalledOnce();
    expect(onActiveSend).toHaveBeenCalledWith("!pwd", undefined, { sideChannel: true, userShell: true });
    expect(within(screen.getByRole("group", { name: "Waiting to send" })).getByText("waiting guidance")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    expect(onActiveStop).not.toHaveBeenCalled();
    activeView.rerender(<ThreadComposer onSend={onActiveSend} onStop={onActiveStop} isStreaming={false} />);
    await waitFor(() => expect(onActiveSend).toHaveBeenCalledTimes(2));
    expect(onActiveSend).toHaveBeenLastCalledWith("waiting guidance");

    for (const command of ["!echo @gimp", "!echo $weather"]) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} cliApps={CLI_APPS} skills={[{ name: "weather", description: "Weather", source: "builtin", available: true }]} />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: command, selectionStart: command.length } });
      expect(input, command).toHaveValue(command);
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend, command).toHaveBeenCalledWith(command, undefined, { sideChannel: true, userShell: true });
    }

    resetComposerTest();
    const onOrdinarySend = vi.fn();
    render(<ThreadComposer onSend={onOrdinarySend} />);
    const ordinaryInput = screen.getByLabelText("Message input");
    fireEvent.change(ordinaryInput, { target: { value: "Please explain !pwd" } });
    fireEvent.keyDown(ordinaryInput, { key: "Enter" });
    expect(onOrdinarySend).toHaveBeenCalledWith("Please explain !pwd", undefined, undefined);

    resetComposerTest();
    const onRejectSend = vi.fn().mockRejectedValue(new Error("Shell send rejected"));
    const rejectView = render(<ThreadComposer onSend={onRejectSend} />, { wrapper: ToastProvider });
    const rejectInput = screen.getByLabelText("Message input");
    fireEvent.change(rejectInput, { target: { value: "!pwd" } });
    fireEvent.keyDown(rejectInput, { key: "Enter" });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Shell send rejected"));
    expect(rejectInput).toHaveValue("!pwd");
    rejectView.rerender(<ThreadComposer onSend={onRejectSend} isStreaming={false} />);
    expect(onRejectSend).toHaveBeenCalledOnce();
    expect(onRejectSend).toHaveBeenCalledWith("!pwd", undefined, { sideChannel: true, userShell: true });

    resetComposerTest();
    const onAttachReject = vi.fn();
    const attachView = render(<ThreadComposer onSend={onAttachReject} />, { wrapper: ToastProvider });
    fireEvent.change(attachView.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "photo.png", { type: "image/png" })] },
    });
    const attachInput = screen.getByLabelText("Message input");
    fireEvent.change(attachInput, { target: { value: "!pwd" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Run Shell command" })).toBeEnabled());
    fireEvent.keyDown(attachInput, { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent("Remove attachments and quoted text before running a command.");
    expect(onAttachReject).not.toHaveBeenCalled();
    expect(attachInput).toHaveValue("!pwd");
    expect(screen.getByRole("button", { name: "Remove attachment" })).toHaveAttribute("aria-description", "photo.png");

    resetComposerTest();
    const onQuoteReject = vi.fn();
    const onQuoteChange = vi.fn();
    render(<ThreadComposer onSend={onQuoteReject} quotedContext="keep this quote" onQuotedContextChange={onQuoteChange} />, { wrapper: ToastProvider });
    const quoteInput = screen.getByLabelText("Message input");
    fireEvent.change(quoteInput, { target: { value: "!pwd" } });
    fireEvent.keyDown(quoteInput, { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent("Remove attachments and quoted text before running a command.");
    expect(quoteInput).toHaveValue("!pwd");
    expect(onQuoteReject).not.toHaveBeenCalled();
    expect(onQuoteChange).not.toHaveBeenCalled();
  });

  it.each(["button", "Escape"])("leaves the entire draft as a normal message on shell exit via %s", exit => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} />);
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "Please explain !pwd" } });
    expect(screen.queryByTestId("composer-shell-mode-chip")).not.toBeInTheDocument();

    for (const text of ["!pwd", "!!urgent check", "  ! !urgent check  ", "![alt](chart.png)"]) {
      onSend.mockClear();
      fireEvent.change(input, { target: { value: text } });
      const chip = screen.getByTestId("composer-shell-mode-chip");
      expect(chip).toHaveTextContent("Host shell command");
      if (exit === "button") fireEvent.click(within(chip).getByRole("button", { name: "Exit shell mode" }));
      else fireEvent.keyDown(input, { key: "Escape" });
      expect(onSend).not.toHaveBeenCalled();
      expect(screen.queryByTestId("composer-shell-mode-chip")).not.toBeInTheDocument();
      expect(input).toHaveValue(text);
      expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend).toHaveBeenCalledWith(text, undefined, undefined);
    }
  });

  it("keeps a literal ! through edits and draft restoration until the prefix is removed and retyped", () => {
    const onSend = vi.fn();
    const store = new ComposerDraftStore();
    const composer = (key: string, draftStore = store) => (
      <ThreadComposer key={key} draftKey={key} draftStore={draftStore} persistDraft onSend={onSend} />
    );
    const view = render(composer("a"));
    const input = () => screen.getByLabelText("Message input");
    const change = (value: string) => fireEvent.change(input(), { target: { value } });
    change("!note");
    fireEvent.keyDown(input(), { key: "Escape" });
    view.rerender(composer("b"));
    change("!note");
    expect(screen.getByRole("button", { name: "Run Shell command" })).toBeVisible();
    view.rerender(composer("a", new ComposerDraftStore()));
    expect(input()).toHaveValue("!note");
    change("!note $workflow");
    expect(screen.queryByTestId("composer-shell-prefix")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    change("note");
    fireEvent.keyDown(input(), { key: "z", ctrlKey: true });
    expect(input()).toHaveValue("!note $workflow");
    expect(screen.queryByTestId("composer-shell-mode-chip")).not.toBeInTheDocument();
    change("note");
    change("!note");
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("!note", undefined, { sideChannel: true, userShell: true });

    view.rerender(<ThreadComposer onSend={onSend} userShellEnabled={false} />);
    change("!pwd");
    expect(screen.queryByTestId("composer-shell-mode-chip")).not.toBeInTheDocument();
  });

  it("classifies slash command lifecycles across side-channel, unloaded metadata, /new, /stop, and /goal", () => {
    const onKnown = vi.fn();
    render(<ThreadComposer onSend={onKnown} placeholder="Type your message..." slashCommands={COMMANDS} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/inspect" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onKnown).toHaveBeenCalledWith("/inspect", undefined, { sideChannel: true });

    resetComposerTest();
    const onUnloaded = vi.fn();
    render(<ThreadComposer onSend={onUnloaded} placeholder="Type your message..." />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/status" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onUnloaded).toHaveBeenCalledWith("/status", undefined, undefined);

    resetComposerTest();
    const onUnloadedStop = vi.fn();
    const onStopUnused = vi.fn();
    render(<ThreadComposer onSend={onUnloadedStop} onStop={onStopUnused} isStreaming />);
    const unloadedInput = screen.getByLabelText("Message input");
    fireEvent.change(unloadedInput, { target: { value: "/stop" } });
    fireEvent.keyDown(unloadedInput, { key: "Enter" });
    expect(onUnloadedStop).toHaveBeenCalledWith("/stop", undefined, { continueActiveTurn: true });
    expect(onStopUnused).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();

    resetComposerTest();
    const onNew = vi.fn();
    const newCommand: SlashCommand[] = [{
      command: "/new", title: "New chat", description: "Reset this chat and start a fresh conversation.",
      icon: "square-pen", lifecycle: "finalize_active_turn", acceptsArgs: false,
    }];
    render(<ThreadComposer onSend={onNew} placeholder="Type your message..." slashCommands={newCommand} />);
    const newInput = screen.getByLabelText("Message input");
    fireEvent.change(newInput, { target: { value: "/new" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onNew).toHaveBeenCalledWith("/new", undefined, { sideChannel: true, finalizeActiveTurn: true });
    fireEvent.change(newInput, { target: { value: "/new with a title" } });
    expect(screen.queryByTestId("composer-slash-command")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onNew).toHaveBeenLastCalledWith("/new with a title", undefined, undefined);

    for (const isStreaming of [false, true]) {
      resetComposerTest();
      const onSend = vi.fn();
      const onStop = vi.fn();
      render(<ThreadComposer onSend={onSend} onStop={onStop} isStreaming={isStreaming} placeholder="Type your message..." slashCommands={COMMANDS} />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "/stop" } });
      fireEvent.keyDown(input, { key: "Escape" });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onStop, `streaming=${isStreaming}`).toHaveBeenCalledTimes(1);
      expect(onSend, `streaming=${isStreaming}`).not.toHaveBeenCalled();
    }

    resetComposerTest();
    const onGoal = vi.fn();
    const goalCommand: SlashCommand[] = [{
      command: "/goal", title: "Start long-running goal",
      description: "Tell the agent to treat the request as a long-running goal.",
      icon: "activity", argHint: "<goal>", lifecycle: "agent_turn_with_args", acceptsArgs: true,
    }];
    render(<ThreadComposer onSend={onGoal} placeholder="Type your message..." slashCommands={goalCommand} />);
    const goalInput = screen.getByLabelText("Message input");
    fireEvent.change(goalInput, { target: { value: "/goal fix the release blocker" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onGoal).toHaveBeenCalledWith("/goal fix the release blocker", undefined, undefined);
    fireEvent.change(goalInput, { target: { value: "/goal" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onGoal).toHaveBeenLastCalledWith("/goal", undefined, { sideChannel: true });
  });
});
