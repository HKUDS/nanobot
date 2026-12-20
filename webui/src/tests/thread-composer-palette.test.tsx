import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { COMMANDS, CLI_APPS, resetComposerTest, rect } from "./thread-composer-fixtures";
import { ThreadComposer } from "@/components/thread/ThreadComposer";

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
  it("opens slash command palette, ranks recents/stop/current status, scrolls selection, and dismisses outside", () => {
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
    const onStop = vi.fn();
    render(<ThreadComposer onSend={vi.fn()} onStop={onStop} isStreaming placeholder="Type your message..." slashCommands={COMMANDS} />);
    const streamInput = screen.getByLabelText("Message input");
    fireEvent.change(streamInput, { target: { value: "/" } });
    expect(screen.getByRole("option", { name: /Stop task/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(streamInput, { key: "Enter" });
    expect(onStop).toHaveBeenCalledTimes(1);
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
