import { fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLI_APPS, MCP_PRESETS, session, resetComposerTest, workspacePickerProps, rect } from "./thread-composer-fixtures";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import type { CliAppInfo, ChatSummary, WorkspaceScopePayload } from "@/lib/types";
import { ToastProvider } from "@/components/ui/toast";
import { SESSION_DRAG_TYPE } from "@/lib/session-drag";

afterEach(resetComposerTest);

describe("ThreadComposer", () => {
  it("completes CLI and MCP mentions via Enter/Tab, scrolls selection, and submits structured metadata", () => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} placeholder="Type your message..." cliApps={CLI_APPS} />);
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
    expect(screen.getByRole("listbox", { name: "Mentions" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /@gimp/i })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("option", { name: /@krita/i })).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: /@blender/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("@Blender ");
    expect(screen.getByTestId("composer-cli-mention-blender")).toHaveTextContent("@Blender");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox", { name: "Mentions" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("@blender", undefined, {
      cliApps: [{ name: "blender", display_name: "Blender", category: "3d", entry_point: "cli-anything-blender", logo_url: null, brand_color: "#E87D0D" }],
    });

    fireEvent.change(input, { target: { value: "use @ble", selectionStart: 8 } });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input).toHaveValue("use @Blender ");
    expect(screen.getByTestId("composer-cli-mention-blender")).toHaveTextContent("@Blender");

    resetComposerTest();
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." cliApps={CLI_APPS} />);
    const midSentenceInput = screen.getByLabelText("Message input");
    fireEvent.change(midSentenceInput, { target: { value: "use @ble tonight", selectionStart: 8 } });
    fireEvent.keyDown(midSentenceInput, { key: "Tab" });
    expect(midSentenceInput).toHaveValue("use @Blender tonight");

    resetComposerTest();
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      render(
        <ThreadComposer
          onSend={vi.fn()} placeholder="Type your message..."
          cliApps={Array.from({ length: 8 }, (_, index) => ({
            name: `app-${index}`, display_name: `App ${index}`, category: "test", description: "Test app",
            requires: "", source: "harness", entry_point: `app-${index}`, install_supported: true,
            installed: true, available: true, status: "installed", logo_url: null, brand_color: "#111827", skill_installed: true,
          }))}
        />,
      );
      const scrollInput = screen.getByLabelText("Message input");
      fireEvent.change(scrollInput, { target: { value: "@", selectionStart: 1 } });
      scrollIntoView.mockClear();
      fireEvent.keyDown(scrollInput, { key: "ArrowDown" });
      fireEvent.keyDown(scrollInput, { key: "ArrowDown" });
      expect(screen.getByRole("option", { name: /@app-2/i })).toHaveAttribute("aria-selected", "true");
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }

    resetComposerTest();
    const onMcpSend = vi.fn();
    render(<ThreadComposer onSend={onMcpSend} placeholder="Type your message..." cliApps={CLI_APPS} mcpPresets={MCP_PRESETS} />);
    const mcpInput = screen.getByLabelText("Message input");
    fireEvent.change(mcpInput, { target: { value: "use @bro", selectionStart: 8 } });
    expect(screen.getByRole("option", { name: /@browserbase/i })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /@figma/i })).not.toBeInTheDocument();
    fireEvent.keyDown(mcpInput, { key: "Tab" });
    expect(mcpInput).toHaveValue("use @\u00a0Browserbase ");
    const mention = screen.getByTestId("composer-mcp-mention-browserbase");
    expect(mention.textContent).toBe("@\u00a0Browserbase");
    expect(mention).toHaveClass("font-normal");
    expect(mention).not.toHaveClass("font-[550]");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onMcpSend).toHaveBeenCalledWith("use @browserbase", undefined, {
      mcpPresets: [{
        name: "browserbase", display_name: "Browserbase", category: "browser",
        transport: "streamableHttp", status: "configured", configured: true,
        logo_url: "https://example.invalid/browserbase.svg", brand_color: "#111827",
      }],
    });
  });

  it("renders mention palette badges/icons, mixed-script spacing, inline logos, brand emphasis, and display names", () => {
    render(<ThreadComposer onSend={vi.fn()} sessions={[session("pricing", "Pricing", "", "bime")]} cliApps={CLI_APPS} mcpPresets={MCP_PRESETS} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "@", selectionStart: 1 } });
    expect(screen.queryByText("CLI Apps")).not.toBeInTheDocument();
    expect(screen.queryByText("MCP servers")).not.toBeInTheDocument();
    const conversation = screen.getByRole("option", { name: /@bime Pricing/i });
    const app = screen.getByRole("option", { name: /@gimp GIMP .* CLI/i });
    const mcp = screen.getByRole("option", { name: /@browserbase Browserbase .* MCP/i });
    expect(conversation.children[0]).toHaveTextContent("@bime");
    expect(conversation.children[1]).toHaveTextContent("Pricing");
    expect(conversation.querySelector('[data-product-icon="conversation"]')).not.toBeInTheDocument();
    expect(app.children[0]).toHaveTextContent("@gimp");
    expect(app.children[1].querySelector("img")).toHaveAttribute("src", CLI_APPS[0].logo_url);
    expect(app.children[1]).toHaveTextContent("GIMP");
    expect(app).toHaveClass("touch-target");
    expect(within(app).getByText("CLI")).toBeInTheDocument();
    expect(within(app).getByText("@gimp")).toBeInTheDocument();
    expect(mcp.children[0]).toHaveTextContent("@browserbase");
    expect(mcp.children[1].querySelector("img")).toHaveAttribute("src", MCP_PRESETS[0].logo_url);
    expect(mcp.children[1]).toHaveTextContent("Browserbase");
    expect(mcp).toHaveClass("touch-target");
    expect(within(mcp).getByText("MCP")).toBeInTheDocument();
    expect(within(mcp).getByText("@browserbase")).toBeInTheDocument();

    resetComposerTest();
    render(<ThreadComposer onSend={vi.fn()} cliApps={CLI_APPS} />);
    const spacingInput = screen.getByLabelText("Message input");
    const spacingVal = "定位原因, 提 @gimp issue, i并提 $workflow";
    fireEvent.change(spacingInput, { target: { value: spacingVal, selectionStart: spacingVal.length } });
    const display = "定位原因, 提 @\u00a0GIMP issue, i并提 $workflow";
    const overlay = spacingInput.previousElementSibling;
    expect(spacingInput).toHaveValue(display);
    expect(overlay).toHaveAttribute("aria-hidden", "true");
    expect(overlay?.textContent).toBe(display);
    expect(spacingInput).toHaveClass("[text-autospace:no-autospace]");
    expect(overlay).toHaveClass("[text-autospace:no-autospace]");
    expect(screen.getByTestId("composer-skill-reference-workflow")).toHaveTextContent("$workflow");

    fireEvent.change(spacingInput, { target: { value: "meeting in @gimp", selectionStart: 16 } });
    expect(spacingInput).toHaveValue("meeting in @\u00a0GIMP");
    const token = screen.getByTestId("composer-cli-mention-gimp");
    expect(token.textContent).toBe("@\u00a0GIMP");
    expect(token).toHaveClass("font-normal", "text-foreground");
    expect(token).not.toHaveClass("font-[550]");
    expect(token.className).not.toContain("zoom-in");
    expect(token.className).not.toContain("px-");
    expect(token.className).not.toContain("mx-");
    expect(token.style.textShadow).toBe("");
    const logo = screen.getByTestId("composer-cli-mention-logo-gimp");
    expect(logo.className).toContain("top-1/2");
    expect(logo.className).toContain("left-0");
    expect(logo.className).not.toContain("-top-");
    expect(logo).toHaveClass("h-[0.9em]", "w-[0.9em]", "rounded-[0.25em]");
    expect(logo.parentElement).toHaveTextContent("@");
    expect(logo.parentElement).toHaveClass("inline");
    expect(logo.parentElement).not.toHaveClass("inline-block");
    expect(logo.parentElement?.className).not.toMatch(/(?:^|\s)(?:w-|m[rlx]-|p[rlx]-)/);

    for (const kind of ["cli", "mcp"] as const) {
      resetComposerTest();
      render(<ThreadComposer
        onSend={vi.fn()}
        cliApps={kind === "cli" ? [{ ...CLI_APPS[0], name: "linear", display_name: "Linear" }] : []}
        mcpPresets={kind === "mcp" ? [{ ...MCP_PRESETS[0], name: "linear", display_name: "Linear" }] : []}
      />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "@linear 帮我查看", selectionStart: 12 } });
      const brandToken = screen.getByTestId(`composer-${kind}-mention-linear`);
      const nameEl = brandToken.lastElementChild!;
      expect(nameEl, kind).toHaveTextContent("Linear");
      expect(nameEl, kind).toHaveClass("[-webkit-text-stroke:0.4px_currentColor]");
      expect(brandToken, kind).toHaveClass("font-normal");
      expect(brandToken.firstElementChild, kind).not.toHaveClass("[-webkit-text-stroke:0.4px_currentColor]");
      expect(input, kind).toHaveValue("@\u00a0Linear 帮我查看");
      expect(input, kind).not.toHaveClass("font-semibold");
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "@\u00a0Linear 帮我查看n" } });
      expect(brandToken.lastElementChild, kind).toBe(nameEl);
      expect(nameEl, kind).toHaveClass("[-webkit-text-stroke:0.4px_currentColor]");
    }

    resetComposerTest();
    const unbrandedApp: CliAppInfo = {
      name: "obsidian-agent-cli", display_name: "Obsidian CLI", category: "productivity",
      description: "Obsidian automation", requires: "", source: "local", entry_point: "obsidian-agent",
      install_supported: true, installed: true, available: true, status: "installed",
      logo_url: null, brand_color: null, skill_installed: true,
    };
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." cliApps={[unbrandedApp]} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "@obsidian-agent-cli", selectionStart: 19 } });
    expect(screen.getByTestId("composer-cli-mention-obsidian-agent-cli")).toHaveClass("text-foreground");

    for (const [name, displayName] of [
      ["linear", "Linear"], ["drawio", "Draw.io"], ["google-drive", "Google Drive"],
      ["iterm2", "iTerm2"], ["gimp", "GIMP"], ["1password", "1Password"],
      ["local", "本地应用"], ["fallback", "  "],
    ] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} cliApps={[{ ...CLI_APPS[0], name, display_name: displayName }]} />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: `请用 @${name} 帮我`, selectionStart: name.length + 5 } });
      const label = displayName.trim() || name;
      expect(input, name).toHaveValue(`请用 @\u00a0${label} 帮我`);
      expect(screen.getByTestId(`composer-cli-mention-${name}`).textContent, name).toBe(`@\u00a0${label}`);
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, name).toHaveBeenCalledWith(`请用 @${name} 帮我`, undefined, {
        cliApps: [expect.objectContaining({ name, display_name: displayName })],
      });
    }
  });

  it("handles brand mention copy/cut/undo/unit-delete, Chinese IME composition, session-switch reset, and scroll mirror", async () => {
    const onMultiSend = vi.fn();
    render(<ThreadComposer onSend={onMultiSend} cliApps={[
      { ...CLI_APPS[0], name: "drive", display_name: "Google Drive" },
      { ...CLI_APPS[1], name: "drawio", display_name: "Draw.io" },
    ]} />);
    const multiInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(multiInput, { target: { value: "@drive @drawio" } });
    multiInput.setSelectionRange(14, 14);
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).type(multiInput, " hello", { skipClick: true });
    expect(multiInput).toHaveValue("@\u00a0Google Drive hello @Draw.io");
    multiInput.setSelectionRange(0, 14);
    const setData = vi.fn();
    fireEvent.copy(multiInput, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith("text/plain", "@drive");
    fireEvent.cut(multiInput, { clipboardData: { setData } });
    expect(multiInput).toHaveValue(" hello @Draw.io");
    fireEvent.keyDown(multiInput, { key: "z", metaKey: true });
    expect(multiInput).toHaveValue("@\u00a0Google Drive hello @Draw.io");
    fireEvent.keyDown(multiInput, { key: "z", metaKey: true, shiftKey: true });
    expect(multiInput).toHaveValue(" hello @Draw.io");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onMultiSend).toHaveBeenCalledWith("hello @drawio", undefined, {
      cliApps: [expect.objectContaining({ name: "drawio" })],
    });

    resetComposerTest();
    render(<ThreadComposer onSend={vi.fn()} mcpPresets={[{ ...MCP_PRESETS[0], name: "drive", display_name: "Google Drive" }]} />);
    const delInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(delInput, { target: { value: "@drive!" } });
    delInput.setSelectionRange(14, 14);
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("{Backspace}");
    expect(delInput).toHaveValue("!");
    fireEvent.keyDown(delInput, { key: "z", ctrlKey: true });
    expect(delInput).toHaveValue("@\u00a0Google Drive!");

    resetComposerTest();
    const onImeSend = vi.fn();
    render(<ThreadComposer onSend={onImeSend} cliApps={[{ ...CLI_APPS[0], name: "drive", display_name: "Google Drive" }]} />);
    const imeInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(imeInput, { target: { value: "@drive " } });
    const logo = screen.getByTestId("composer-cli-mention-logo-drive");
    fireEvent.compositionStart(imeInput);
    expect(screen.getByTestId("composer-cli-mention-logo-drive")).toBe(logo);
    fireEvent.change(imeInput, { target: { value: "@\u00a0Google Drive 中", selectionStart: 16 } });
    expect(imeInput).toHaveValue("@\u00a0Google Drive 中");
    expect(imeInput).toHaveClass("text-transparent");
    expect(imeInput.previousElementSibling).toHaveClass("z-20");
    expect(screen.getByTestId("composer-cli-mention-logo-drive")).toBe(logo);
    expect(imeInput.previousElementSibling?.textContent).toBe(imeInput.value);
    fireEvent.keyDown(imeInput, { key: "Enter", isComposing: true });
    expect(onImeSend).not.toHaveBeenCalled();
    fireEvent.compositionEnd(imeInput, { data: "中" });
    expect(imeInput).toHaveValue("@\u00a0Google Drive 中");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onImeSend).toHaveBeenCalledWith("@drive 中", undefined, {
      cliApps: [expect.objectContaining({ name: "drive" })],
    });

    resetComposerTest();
    const onCancelImeSend = vi.fn();
    render(<ThreadComposer onSend={onCancelImeSend} mcpPresets={[{ ...MCP_PRESETS[0], name: "drive", display_name: "Google Drive" }]} />);
    const cancelInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(cancelInput, { target: { value: "@drive next" } });
    cancelInput.setSelectionRange(4, 4);
    fireEvent.compositionStart(cancelInput);
    fireEvent.change(cancelInput, { target: { value: "@\u00a0Gonogle Drive next", selectionStart: 5 } });
    fireEvent.change(cancelInput, { target: { value: "@\u00a0Google Drive next", selectionStart: 4 } });
    fireEvent.compositionEnd(cancelInput, { data: "" });
    expect(cancelInput).toHaveValue("@\u00a0Google Drive next");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onCancelImeSend).toHaveBeenCalledWith("@drive next", undefined, {
      mcpPresets: [expect.objectContaining({ name: "drive" })],
    });

    resetComposerTest();
    const props = { onSend: vi.fn(), cliApps: CLI_APPS };
    const { rerender } = render(<ThreadComposer {...props} pendingQueueKey="chat-a" />);
    const switchInput = screen.getByLabelText("Message input");
    fireEvent.change(switchInput, { target: { value: "@gimp " } });
    fireEvent.compositionStart(switchInput);
    fireEvent.change(switchInput, { target: { value: "@\u00a0GIMP 草稿" } });
    rerender(<ThreadComposer {...props} pendingQueueKey="chat-b" />);
    expect(switchInput).toHaveValue("");
    fireEvent.compositionEnd(switchInput, { data: "草稿" });
    fireEvent.keyDown(switchInput, { key: "z", metaKey: true });
    expect(switchInput).toHaveValue("");

    resetComposerTest();
    render(<ThreadComposer onSend={vi.fn()} cliApps={CLI_APPS} />);
    const scrollInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(scrollInput, { target: { value: "@gimp\n" } });
    const overlay = scrollInput.previousElementSibling as HTMLElement;
    expect(overlay.textContent).toBe("@\u00a0GIMP\n\u200b");
    expect(scrollInput).toHaveClass("block");
    scrollInput.scrollTop = 80;
    fireEvent.scroll(scrollInput);
    expect(overlay.scrollTop).toBe(80);
  });
});

describe("ThreadComposer", () => {
  it("completes agents only at the start and keeps a conflicting chat handle separate", () => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} sessions={[session("review", "Review", "", "bime")]}
      agents={[{ name: "bime", description: "Reviewer" }]} />);
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "ask @bi", selectionStart: 7 } });
    expect(screen.queryByRole("group", { name: "Agents" })).toBeNull();
    fireEvent.change(input, { target: { value: "@bi", selectionStart: 3 } });
    expect(screen.getByRole("option", { name: /@bime / })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: /@\[bime\]/ }));
    expect(input).toHaveValue("@[bime] ");
    fireEvent.change(input, { target: { value: "@[bime] review" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("@[bime] review", undefined, undefined);
  });

  it("renders non-blank agent rows with Agent badges and supports leading whitespace before @", () => {
    const onSend = vi.fn();
    const onMentionSearch = vi.fn();
    render(
      <ThreadComposer
        onSend={onSend}
        onMentionSearch={onMentionSearch}
        agents={[
          { name: "quick-bot", description: "" },
          { name: "reviewer", description: "Audits pull requests" },
        ]}
      />,
    );
    const input = screen.getByLabelText("Message input");

    // Leading whitespace still opens the Agents group and notifies atStart=true.
    fireEvent.change(input, { target: { value: "  @", selectionStart: 3 } });
    expect(onMentionSearch).toHaveBeenLastCalledWith(true);
    const agentsGroup = screen.getByRole("group", { name: "Agents" });

    const quickOption = within(agentsGroup).getByRole("option", { name: "@[quick-bot] quick-bot Agent" });
    expect(quickOption).toHaveTextContent("@[quick-bot]");
    expect(quickOption).toHaveTextContent("quick-bot");
    expect(within(quickOption).getByText("Agent")).toBeInTheDocument();

    const reviewerOption = within(agentsGroup).getByRole("option", { name: "@[reviewer] reviewer Audits pull requests Agent" });
    expect(reviewerOption).toHaveTextContent("reviewer");
    expect(reviewerOption).toHaveTextContent("Audits pull requests");
    expect(within(reviewerOption).getByText("Agent")).toBeInTheDocument();

    // Typing leading whitespace + @[ also matches and completes cleanly, trimming on submit.
    fireEvent.change(input, { target: { value: "  @[qu", selectionStart: 6 } });
    fireEvent.click(screen.getByRole("option", { name: /@\[quick-bot\]/ }));
    expect(input).toHaveValue("  @[quick-bot] ");
    fireEvent.change(input, { target: { value: "  @[quick-bot] check status" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("@[quick-bot] check status", undefined, undefined);
  });

  it("recognizes typed, pasted, punctuated, and palette-completed session handles while ignoring invalid handles", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    for (const entry of ["typed", "pasted"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "bari")];
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input");
      const text = "参考 @bime @bime @BARI";
      if (entry === "typed") await user.type(input, text);
      else { await user.click(input); await user.paste(text); }
      expect(screen.getAllByTestId("composer-session-mention-bime"), entry).toHaveLength(2);
      expect(screen.getByTestId("composer-session-mention-bari"), entry).toHaveTextContent("@BARI");
      await user.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, entry).toHaveBeenCalledWith(text, undefined, {
        sessionMentions: targets.map((target) => ({
          id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
        })),
      });
    }

    for (const entry of ["typed", "pasted"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "luma")];
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input");
      const text = "@bime、@luma，@luma";
      if (entry === "typed") await user.type(input, text);
      else { await user.click(input); await user.paste(text); }
      expect(screen.getByTestId("composer-session-mention-bime"), entry).toHaveTextContent("@bime");
      expect(screen.getAllByTestId("composer-session-mention-luma"), entry).toHaveLength(2);
      await user.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, entry).toHaveBeenCalledWith(text, undefined, {
        sessionMentions: targets.map((target) => ({
          id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
        })),
      });
    }

    for (const separator of ["、", ",", "："] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "luma")];
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input");
      const text = `@bime${separator}@lu`;
      fireEvent.change(input, { target: { value: text, selectionStart: text.length } });
      expect(screen.getByRole("option", { name: /@luma/i }), separator).toBeInTheDocument();
      fireEvent.keyDown(input, { key: "Tab" });
      expect(input, separator).toHaveValue(`@bime${separator}@luma `);
      expect(screen.getByTestId("composer-session-mention-luma"), separator).toHaveTextContent("@luma");
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, separator).toHaveBeenCalledWith(`@bime${separator}@luma`, undefined, {
        sessionMentions: targets.map((target) => ({
          id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
        })),
      });
    }

    resetComposerTest();
    const onInvalidSend = vi.fn();
    render(<ThreadComposer onSend={onInvalidSend} sessions={[session("pricing", "Pricing", "", "bime")]} />);
    const invalidText = "@missing @bi @bimex @Pricing mail@bime word@bime /tmp/@bime";
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: invalidText, selectionStart: invalidText.length } });
    expect(screen.queryByTestId("composer-session-mention-bime")).not.toBeInTheDocument();
    expect(screen.queryByRole("listbox", { name: "Mentions" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onInvalidSend).toHaveBeenCalledWith(invalidText, undefined, undefined);

    resetComposerTest();
    const onEditSend = vi.fn();
    const bariTarget = session("notes", "Notes", "", "bari");
    render(<ThreadComposer onSend={onEditSend} sessions={[session("pricing", "Pricing", "", "bime"), bariTarget]} />);
    const editInput = screen.getByLabelText("Message input");
    fireEvent.change(editInput, { target: { value: "@bime @bari" } });
    expect(screen.getByTestId("composer-session-mention-bime")).toBeInTheDocument();
    fireEvent.change(editInput, { target: { value: "@bim @bari" } });
    expect(screen.queryByTestId("composer-session-mention-bime")).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-session-mention-bari")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onEditSend).toHaveBeenCalledWith("@bim @bari", undefined, {
      sessionMentions: [{ id: bariTarget.handle?.id, name: "bari", session_key: bariTarget.key, title: "Notes" }],
    });

    resetComposerTest();
    const onPrioSend = vi.fn();
    const prioTargets = [session("image-notes", "Image notes", "", "gimp"), session("browser-notes", "Browser notes", "", "bari")];
    render(<ThreadComposer onSend={onPrioSend} sessions={prioTargets} cliApps={CLI_APPS} mcpPresets={[{ ...MCP_PRESETS[0], name: "bari" }]} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "@gimp @bari" } });
    expect(screen.getByTestId("composer-session-mention-gimp")).toBeInTheDocument();
    expect(screen.getByTestId("composer-session-mention-bari")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-cli-mention-gimp")).not.toBeInTheDocument();
    expect(screen.queryByTestId("composer-mcp-mention-bari")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onPrioSend).toHaveBeenCalledWith("@gimp @bari", undefined, {
      sessionMentions: prioTargets.map((target) => ({
        id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
      })),
    });
  });

  it("handles persisted session mentions, drag/drop previews, self-drop rejection, nine mentions, and handle reuse stability", () => {
    const onPaletteSend = vi.fn();
    render(<ThreadComposer onSend={onPaletteSend} placeholder="Type your message..." sessions={[session("pricing", "收费设计", "讨论云存储")]} />);
    const paletteInput = screen.getByLabelText("Message input");
    fireEvent.change(paletteInput, { target: { value: "参考 @收费", selectionStart: 6 } });
    expect(screen.getByRole("group", { name: "Nanobot conversations" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /@收费设计/i })).toBeInTheDocument();
    fireEvent.keyDown(paletteInput, { key: "Tab" });
    expect(paletteInput).toHaveValue("参考 @收费设计 ");
    const mention = screen.getByTestId("composer-session-mention-收费设计");
    expect(mention).toHaveTextContent("@收费设计");
    expect(mention).toHaveClass("font-normal");
    expect(mention).not.toHaveClass("font-[550]");
    expect(mention.closest("a")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onPaletteSend).toHaveBeenCalledWith("参考 @收费设计", undefined, {
      sessionMentions: [{ id: session("pricing", "收费设计").handle?.id, name: "收费设计", session_key: "websocket:pricing", title: "收费设计" }],
    });

    resetComposerTest();
    const onDropSend = vi.fn();
    render(<ThreadComposer onSend={onDropSend} placeholder="Type your message..." sessions={[session("pricing", "收费设计", "讨论云存储")]} />);
    const dropInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(dropInput, { target: { value: "Compare notes" } });
    dropInput.setSelectionRange(7, 7);
    const dataTransfer = {
      types: [SESSION_DRAG_TYPE], effectAllowed: "copy", dropEffect: "none", files: [],
      getData: (type: string) => (type === SESSION_DRAG_TYPE ? "websocket:pricing" : ""),
    };
    fireEvent.dragEnter(dropInput, { dataTransfer });
    fireEvent.dragOver(dropInput, { dataTransfer });
    expect(dropInput).toHaveValue("Compare notes");
    expect(screen.getByTestId("composer-session-drag-preview")).toHaveTextContent("@收费设计");
    fireEvent.dragEnd(document);
    expect(screen.queryByTestId("composer-session-drag-preview")).not.toBeInTheDocument();
    fireEvent.dragEnter(dropInput, { dataTransfer });
    fireEvent.dragOver(dropInput, { dataTransfer });
    fireEvent.drop(dropInput, { dataTransfer });
    expect(dropInput).toHaveValue("Compare @收费设计 notes");
    expect(screen.queryByTestId("composer-session-drag-preview")).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-session-mention-收费设计")).toHaveTextContent("@收费设计");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onDropSend).toHaveBeenCalledWith("Compare @收费设计 notes", undefined, {
      sessionMentions: [{ id: session("pricing", "收费设计").handle?.id, name: "收费设计", session_key: "websocket:pricing", title: "收费设计" }],
    });

    resetComposerTest();
    const onPunctDrop = vi.fn();
    const punctTargets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "luma")];
    render(<ThreadComposer onSend={onPunctDrop} sessions={punctTargets} />);
    const punctInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(punctInput, { target: { value: "@bime、", selectionStart: 6 } });
    const punctDt = { types: [SESSION_DRAG_TYPE], files: [], getData: () => punctTargets[1].key };
    fireEvent.dragOver(punctInput, { dataTransfer: punctDt });
    expect(screen.getByTestId("composer-session-drag-preview")).toHaveTextContent("@luma");
    expect(punctInput).toHaveValue("@bime、");
    fireEvent.drop(punctInput, { dataTransfer: punctDt });
    expect(punctInput).toHaveValue("@bime、@luma ");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onPunctDrop).toHaveBeenCalledWith("@bime、@luma", undefined, {
      sessionMentions: punctTargets.map((target) => ({
        id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
      })),
    });

    resetComposerTest();
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." sessions={[]} />);
    const selfInput = screen.getByLabelText("Message input");
    const selfDt = { types: [SESSION_DRAG_TYPE], effectAllowed: "copyMove", dropEffect: "copy", files: [], getData: () => "websocket:current" };
    expect(fireEvent.dragEnter(selfInput, { dataTransfer: selfDt })).toBe(true);
    expect(fireEvent.dragOver(selfInput, { dataTransfer: selfDt })).toBe(true);
    expect(screen.queryByTestId("composer-session-drag-preview")).not.toBeInTheDocument();

    for (const separator of [" ", "、"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = Array.from({ length: 9 }, (_, index) => session(`topic-${index}`, `Topic${index}`));
      render(<ThreadComposer onSend={onSend} sessions={targets} />, { wrapper: ToastProvider });
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: targets.map((target) => `@${target.handle?.name}`).join(separator) } });
      for (const target of targets) {
        expect(screen.getByTestId(`composer-session-mention-${target.handle?.name}`), separator).toBeInTheDocument();
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[0]?.[2].sessionMentions.map((m: { session_key: string }) => m.session_key), separator)
        .toEqual(targets.map((target) => target.key));
    }

    for (const entry of ["palette", "drop"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = Array.from({ length: 9 }, (_, index) => session(`topic-${index}`, `Topic${index}`, "", `ref${index}x`));
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
      const text = `${targets.slice(0, 8).map((target) => `@${target.handle?.name}`).join(" ")} @ref8`;
      fireEvent.change(input, { target: { value: text, selectionStart: text.length } });
      expect(screen.getByRole("option", { name: /@ref8x/i }), entry).toBeInTheDocument();
      if (entry === "palette") fireEvent.keyDown(input, { key: "Tab" });
      else {
        const dt = { types: [SESSION_DRAG_TYPE], files: [], getData: () => targets[8].key };
        input.setSelectionRange(text.lastIndexOf("@"), text.length);
        fireEvent.dragOver(input, { dataTransfer: dt });
        expect(screen.getByTestId("composer-session-drag-preview"), entry).toHaveTextContent("@ref8x");
        fireEvent.drop(input, { dataTransfer: dt });
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[0]?.[2].sessionMentions.map((m: { session_key: string }) => m.session_key), entry)
        .toEqual(targets.map((target) => target.key));
    }

    for (const entry of ["typed", "selected"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const target = session("z-target", "Plan", "Original plan");
      const { rerender } = render(<ThreadComposer onSend={onSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." sessions={[target]} />);
      const input = screen.getByLabelText("Message input");
      if (entry === "typed") fireEvent.change(input, { target: { value: "@Plan " } });
      else { fireEvent.change(input, { target: { value: "@", selectionStart: 1 } }); fireEvent.keyDown(input, { key: "Tab" }); }
      const replacement = session("a-new", "New plan", "", "Plan");
      rerender(<ThreadComposer onSend={onSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." sessions={[replacement]} />);
      expect(screen.getByTestId("composer-session-mention-Plan"), entry).toHaveTextContent("@Plan");
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.click(screen.getByRole("button", { name: "Send now" }));
      expect(onSend, entry).toHaveBeenCalledWith("@Plan", undefined, {
        sessionMentions: [{ id: session("z-target", "Plan").handle?.id, name: "Plan", session_key: "websocket:z-target", title: "Plan" }],
        continueActiveTurn: true,
      });
    }

    for (const entry of ["palette", "drop"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const original = session("original", "Original plan", "", "bime");
      const replacement = session("replacement", "New plan", "", "bime");
      const composer = (target: ChatSummary) => <ThreadComposer onSend={onSend} sessions={[target]} />;
      const { rerender } = render(composer(original));
      const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "@bime " } });
      rerender(composer(replacement));
      const dt = { types: [SESSION_DRAG_TYPE], files: [], getData: () => replacement.key };
      if (entry === "palette") {
        fireEvent.change(input, { target: { value: "@bime @bi", selectionStart: 9 } });
        expect(screen.queryByRole("option", { name: /@bime/i }), entry).not.toBeInTheDocument();
      } else {
        fireEvent.dragOver(input, { dataTransfer: dt });
        expect(screen.queryByTestId("composer-session-drag-preview"), entry).not.toBeInTheDocument();
        fireEvent.drop(input, { dataTransfer: dt });
        expect(input, entry).toHaveValue("@bime ");
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[0]?.[2].sessionMentions, entry).toEqual([{
        id: original.handle?.id, name: "bime", session_key: original.key, title: original.title,
      }]);
      if (entry === "palette") {
        fireEvent.change(input, { target: { value: "@bi", selectionStart: 3 } });
        expect(screen.getByRole("option", { name: /@bime/i }), entry).toBeInTheDocument();
        fireEvent.keyDown(input, { key: "Tab" });
      } else {
        fireEvent.dragOver(input, { dataTransfer: dt });
        expect(screen.getByTestId("composer-session-drag-preview"), entry).toHaveTextContent("@bime");
        fireEvent.drop(input, { dataTransfer: dt });
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[1]?.[2].sessionMentions, entry).toEqual([{
        id: replacement.handle?.id, name: "bime", session_key: replacement.key, title: replacement.title,
      }]);
    }
  });
});

describe("ThreadComposer", () => {
  it("explains workspace permissions on hover/dropdown and updates access mode via menu or keyboard", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    for (const [mode, label, description] of [
      ["restricted", "Workspace only", "Read and edit only this directory; skills and memory stay read-only."],
      ["full", "Full access", "Access any directory and run commands on this machine."],
    ] as const) {
      resetComposerTest();
      render(<ThreadComposer onSend={vi.fn()} workspaceScope={{ project_path: "/tmp/project", project_name: "project", access_mode: mode, restrict_to_workspace: mode === "restricted" }} onWorkspaceScopeChange={vi.fn()} />);
      const access = screen.getByRole("button", { name: `Workspace access mode: ${label}` });
      expect(access, mode).toHaveTextContent(label);
      expect(document.getElementById(access.getAttribute("aria-describedby")!), mode).toHaveTextContent(description);
      await user.hover(access);
      expect(await screen.findByRole("tooltip"), mode).toHaveTextContent(description);
    }

    resetComposerTest();
    const onWorkspaceScopeChange = vi.fn();
    const restricted: WorkspaceScopePayload = {
      project_path: "/tmp/project", project_name: "project",
      access_mode: "restricted", restrict_to_workspace: true,
    };
    const composer = (workspaceScope: WorkspaceScopePayload, disabled = false) => (
      <ThreadComposer onSend={vi.fn()} placeholder="Type your message..."
        workspaceScope={workspaceScope} workspaceScopeDisabled={disabled}
        onWorkspaceScopeChange={onWorkspaceScopeChange} />
    );
    const { rerender } = render(composer(restricted));
    const access = screen.getByRole("button", { name: "Workspace access mode: Workspace only" });
    const full = { ...restricted, access_mode: "full" as const, restrict_to_workspace: false };
    await user.click(access);
    const menu = screen.getByRole("menu");
    expect(within(menu).getByText("Read and edit only this directory; skills and memory stay read-only.")).toBeVisible();
    expect(within(menu).getByText("Access any directory and run commands on this machine.")).toBeVisible();
    expect(screen.getByRole("menuitemradio", { name: "Workspace only" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemradio", { name: "Full access" })).toHaveAttribute("aria-checked", "false");
    expect(onWorkspaceScopeChange).not.toHaveBeenCalled();
    await user.click(screen.getByRole("menuitemradio", { name: "Workspace only" }));
    expect(onWorkspaceScopeChange).not.toHaveBeenCalled();
    await user.click(access);
    await user.click(screen.getByRole("menuitemradio", { name: "Full access" }));
    expect(onWorkspaceScopeChange).toHaveBeenCalledTimes(1);
    expect(onWorkspaceScopeChange).toHaveBeenCalledWith(full);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    rerender(composer(full));
    expect(access).toHaveAccessibleName("Workspace access mode: Full access");
    await user.click(access);
    expect(screen.getByRole("menuitemradio", { name: "Full access" })).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(onWorkspaceScopeChange).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(access).toHaveFocus());
    await user.keyboard("{Enter}{Home}{Enter}");
    expect(onWorkspaceScopeChange).toHaveBeenLastCalledWith(restricted);
    rerender(composer(full, true));
    expect(access).toBeDisabled();
    await user.click(access);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(onWorkspaceScopeChange).toHaveBeenCalledTimes(2);
  });

  it("opens searchable project selection across platforms and preserves access mode when browsing or entering paths", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const onWorkspaceScopeChange = vi.fn();
    const defaultScope = {
      project_path: "/Users/test/.nanobot/workspace",
      project_name: "workspace",
      access_mode: "restricted" as const,
      restrict_to_workspace: true,
    };
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
        workspaceScope={{ ...defaultScope, access_mode: "full", restrict_to_workspace: false }}
        workspaceDefaultScope={defaultScope} {...workspacePickerProps(defaultScope)}
        workspaceControls={{ can_change_project: true, can_browse_directories: true, can_resolve_project: true }}
        onWorkspaceScopeChange={onWorkspaceScopeChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    expect(await screen.findByRole("button", { name: "/Users/test/.nanobot/workspace" })).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "relative/project" } });
    expect(screen.queryByRole("option", { name: "relative/project" })).not.toBeInTheDocument();
    expect(onWorkspaceScopeChange).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "/Users/test/project-alpha" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onWorkspaceScopeChange).toHaveBeenCalledWith(expect.objectContaining({
      project_path: "/Users/test/project-alpha", project_name: "project-alpha", access_mode: "full", restrict_to_workspace: false,
    }));
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
    fireEvent.change(await screen.findByRole("combobox"), { target: { value: "~/Pictures/Photos" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onWorkspaceScopeChange).toHaveBeenLastCalledWith(expect.objectContaining({
      project_path: "/Users/test/Pictures/Photos", project_name: "Photos", access_mode: "full", restrict_to_workspace: false,
    }));

    for (const [osName, projectPath, selectedPath] of [
      ["Windows", "D:\\Users\\test\\.nanobot\\workspace", "D:\\path\\to\\project"],
      ["Windows UNC", "\\\\server\\share\\workspace", "\\\\server\\share\\project"],
      ["macOS", "/Users/test/.nanobot/workspace", "/Users/name/project"],
      ["Linux", "/home/test/.nanobot/workspace", "/home/name/project"],
    ] as const) {
      resetComposerTest();
      const onPathChange = vi.fn();
      const osScope = { project_path: projectPath, project_name: "workspace", access_mode: "restricted" as const, restrict_to_workspace: true };
      render(
        <ThreadComposer
          onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
          workspaceScope={osScope} workspaceDefaultScope={osScope} {...workspacePickerProps(osScope)}
          workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={onPathChange}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      fireEvent.change(await screen.findByRole("combobox"), { target: { value: selectedPath } });
      await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" }), osName).toBeEnabled());
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
      await waitFor(() => expect(onPathChange, osName).toHaveBeenCalledWith(expect.objectContaining({ project_path: selectedPath })));
    }

    resetComposerTest();
    const onNativeChange = vi.fn();
    const nativeScope = { project_path: "/Users/test/.nanobot/workspace", project_name: "workspace", access_mode: "full" as const, restrict_to_workspace: false };
    const project = { path: `${nativeScope.project_path}/project`, name: "project" };
    const onBrowseWorkspaceDirectories = vi.fn((rawPath: string) => {
      const path = rawPath.replace(/\/$/, "");
      return Promise.resolve({
        path, parent: path === nativeScope.project_path ? "/Users/test/.nanobot" : nativeScope.project_path,
        entries: path === nativeScope.project_path ? [project] : [],
        truncated: false, host: "dev-mac", platform: "Darwin",
      });
    });
    const onResolveWorkspaceProject = vi.fn().mockResolvedValue(project);
    Object.defineProperty(window, "nanobotHost", {
      configurable: true,
      value: { getRuntimeInfo: vi.fn(), restartEngine: vi.fn(), openLogs: vi.fn(), exportDiagnostics: vi.fn() },
    });
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
        workspaceScope={nativeScope} workspaceDefaultScope={nativeScope} {...workspacePickerProps(nativeScope)}
        workspaceControls={{ can_change_project: true, can_browse_directories: true, can_resolve_project: true }}
        onBrowseWorkspaceDirectories={onBrowseWorkspaceDirectories}
        onResolveWorkspaceProject={onResolveWorkspaceProject}
        onWorkspaceScopeChange={onNativeChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    expect(screen.getByRole("dialog", { name: "Choose directory" })).toBeInTheDocument();
    await user.click(await screen.findByRole("option", { name: project.path }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    expect(onNativeChange).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose directory" })).not.toBeInTheDocument());
    expect(onResolveWorkspaceProject).toHaveBeenCalledWith(project.path);
    expect(onNativeChange).toHaveBeenCalledWith(expect.objectContaining({
      project_path: project.path, project_name: project.name, access_mode: "full", restrict_to_workspace: false,
    }));

    resetComposerTest();
    const onFullChange = vi.fn();
    const fullScope = { project_path: "/srv/nanobot/workspace", project_name: "workspace", access_mode: "full" as const, restrict_to_workspace: false };
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
        workspaceScope={fullScope} workspaceDefaultScope={fullScope} {...workspacePickerProps(fullScope)}
        workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={onFullChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    fireEvent.change(await screen.findByRole("combobox"), { target: { value: "/srv/nas-project" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onFullChange).toHaveBeenCalledWith(expect.objectContaining({
      project_path: "/srv/nas-project", access_mode: "full", restrict_to_workspace: false,
    }));
  });

  it("locks project selection independently of permission menu and keeps controls mounted across composer widths", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const onWorkspaceScopeChange = vi.fn();
    const defaultScope = {
      project_path: "/Users/test/.nanobot/workspace", project_name: "workspace",
      access_mode: "full" as const, restrict_to_workspace: false,
    };
    const composer = (workspaceControlsHidden: boolean, variant: "hero" | "thread" = "hero", workspaceProjectLocked = false) => (
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant={variant}
        workspaceControlsHidden={workspaceControlsHidden} workspaceProjectLocked={workspaceProjectLocked}
        workspaceScope={defaultScope} workspaceDefaultScope={defaultScope} {...workspacePickerProps(defaultScope)}
        workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={onWorkspaceScopeChange}
      />
    );
    const { container, rerender } = render(composer(false));
    const trigger = screen.getByRole("button", { name: "Switch directory" });
    expect(trigger).toHaveTextContent("workspace");
    const access = screen.getByRole("button", { name: "Workspace access mode: Full access" });
    const footer = container.querySelector(".thread-composer-footer-primary")!;
    expect(Array.from(footer.querySelectorAll("button"))).toEqual([
      screen.getByRole("button", { name: "Attach files" }), access,
    ]);
    const meta = container.querySelector(".thread-composer-meta")!;
    expect(meta).toContainElement(trigger);
    expect(container.querySelector(".thread-composer-surface")!.nextElementSibling).toBe(meta);
    rerender(composer(true));
    expect(screen.queryByRole("button", { name: "Switch directory" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Workspace access mode: Full access" })).not.toBeInTheDocument();
    rerender(composer(false));
    expect(screen.getByRole("button", { name: "Switch directory" })).toBeEnabled();
    rerender(composer(false, "thread"));
    expect(screen.getByRole("button", { name: "Switch directory" })).toBeEnabled();
    rerender(composer(false, "thread", true));
    expect(screen.queryByRole("button", { name: "Switch directory" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Workspace access mode: Full access" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Workspace only" }));
    expect(onWorkspaceScopeChange).toHaveBeenCalledWith({ ...defaultScope, access_mode: "restricted", restrict_to_workspace: true });
    rerender(composer(true, "thread", true));
    expect(screen.queryByText("workspace")).not.toBeInTheDocument();

    resetComposerTest();
    let width = 390;
    vi.stubGlobal("innerWidth", width);
    vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ width, height: 160 }));
    const resizeScope = { project_path: "/srv/workspace", project_name: "workspace", access_mode: "full" as const };
    const resizeView = render(<ThreadComposer variant="hero" onSend={vi.fn()} workspaceScope={resizeScope}
      workspaceDefaultScope={resizeScope} {...workspacePickerProps(resizeScope)} workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={vi.fn()} />);
    const resizeInput = screen.getByRole("textbox");
    const row = resizeView.container.querySelector(".thread-composer-meta")!;
    const resizeTrigger = screen.getByRole("button", { name: "Switch directory" });
    const resizeAccess = screen.getByRole("button", { name: "Workspace access mode: Full access" });
    expect(row.querySelector(".thread-composer-workspace-group")).toContainElement(resizeTrigger);
    expect(resizeView.container.querySelector(".thread-composer-footer-primary")).toContainElement(resizeAccess);
    width = 800;
    vi.stubGlobal("innerWidth", width);
    fireEvent(window, new Event("resize"));
    expect(resizeView.container.querySelector(".thread-composer-meta")).toBe(row);
    expect(screen.getByRole("button", { name: "Switch directory" })).toBe(resizeTrigger);
    expect(screen.getByRole("button", { name: "Workspace access mode: Full access" })).toBe(resizeAccess);
    expect(screen.getByRole("textbox")).toBe(resizeInput);
  });
});
