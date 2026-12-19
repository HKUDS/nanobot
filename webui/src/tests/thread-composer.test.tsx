import { act, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { COMMANDS, CLI_APPS, resetComposerTest, stubCoarsePointer } from "./thread-composer-fixtures";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ToastProvider } from "@/components/ui/toast";
import type { SlashCommand } from "@/lib/types";

afterEach(resetComposerTest);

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
