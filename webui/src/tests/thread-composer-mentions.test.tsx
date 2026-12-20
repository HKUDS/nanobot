import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CLI_APPS, MCP_PRESETS, session, resetComposerTest } from "./thread-composer-fixtures";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import type { CliAppInfo } from "@/lib/types";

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
    await userEvent.type(multiInput, " hello", { skipClick: true });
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
    await userEvent.keyboard("{Backspace}");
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
