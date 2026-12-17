import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { COMMANDS, CLI_APPS, session, mockBlobUrls, mockVoiceRecorder, resetComposerTest } from "./thread-composer-fixtures";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ToastProvider } from "@/components/ui/toast";
import { COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS, ComposerDraftStore } from "@/lib/composer-draft";
import type { ChatSummary, WorkspaceScopePayload } from "@/lib/types";

afterEach(resetComposerTest);

describe("session composer drafts", () => {
  it("persists resolved draft handles, independent session drafts, IME text, and attachments/quotes across switches", async () => {
    const handleStore = new ComposerDraftStore();
    const onHandleSend = vi.fn();
    const target = session("pricing", "Pricing", "", "bime");
    const handleComposer = (sessions: ChatSummary[], store = handleStore) => (
      <ThreadComposer draftKey="typed-handle" draftStore={store} persistDraft onSend={onHandleSend} sessions={sessions} />
    );
    const handleView = render(handleComposer([]));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "参考 @bime" } });
    expect(screen.queryByTestId("composer-session-mention-bime")).not.toBeInTheDocument();
    handleView.rerender(handleComposer([target]));
    expect(screen.getByTestId("composer-session-mention-bime")).toBeInTheDocument();
    handleView.unmount();
    render(handleComposer([], new ComposerDraftStore()));
    expect(screen.getByLabelText("Message input")).toHaveValue("参考 @bime");
    expect(screen.getByTestId("composer-session-mention-bime")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onHandleSend).toHaveBeenCalledWith("参考 @bime", undefined, {
      sessionMentions: [{ id: target.handle?.id, name: "bime", session_key: target.key, title: "Pricing" }],
    });

    resetComposerTest();
    const switchStore = new ComposerDraftStore();
    const switchComposer = (key: string) => <ThreadComposer key={key} draftKey={key} draftStore={switchStore} onSend={vi.fn()} />;
    const switchView = render(switchComposer("chat-a"));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "  draft A\nnext line" } });
    switchView.rerender(switchComposer("chat-b"));
    expect(screen.getByLabelText("Message input")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "draft B" } });
    switchView.rerender(switchComposer("chat-a"));
    expect(screen.getByLabelText("Message input")).toHaveValue("  draft A\nnext line");
    fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "z", ctrlKey: true });
    expect(screen.getByLabelText("Message input")).toHaveValue("  draft A\nnext line");
    switchView.unmount();
    render(switchComposer("chat-b"));
    expect(screen.getByLabelText("Message input")).toHaveValue("draft B");

    resetComposerTest();
    const imeStore = new ComposerDraftStore();
    const imeComposer = (key: string) => <ThreadComposer key={key} draftKey={key} draftStore={imeStore} onSend={vi.fn()} cliApps={CLI_APPS} />;
    const imeView = render(imeComposer("chat-a"));
    const imeInput = screen.getByLabelText("Message input");
    fireEvent.change(imeInput, { target: { value: "@gimp " } });
    fireEvent.compositionStart(imeInput);
    fireEvent.change(imeInput, { target: { value: "@\u00a0GIMP 草稿" } });
    imeView.rerender(imeComposer("chat-b"));
    expect(screen.getByLabelText("Message input")).toHaveValue("");
    imeView.rerender(imeComposer("chat-a"));
    expect(screen.getByLabelText("Message input")).toHaveValue("@\u00a0GIMP 草稿");

    resetComposerTest();
    mockBlobUrls();
    const quoteStore = new ComposerDraftStore();
    const onQuoteSend = vi.fn();
    const quoteComposer = (key: string, quote = quoteStore.get(key)?.quotedContext) => (
      <ThreadComposer key={key} draftKey={key} draftStore={quoteStore} quotedContext={quote} onSend={onQuoteSend} />
    );
    const quoteView = render(quoteComposer("chat-a", "quoted answer"));
    fireEvent.change(quoteView.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "draft.png", { type: "image/png" })] },
    });
    quoteView.rerender(quoteComposer("chat-b"));
    expect(screen.queryByRole("img", { name: "draft.png" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Quoted context")).not.toBeInTheDocument();
    quoteView.rerender(quoteComposer("chat-a"));
    expect(await screen.findByRole("img", { name: "draft.png" })).toBeInTheDocument();
    expect(screen.getByLabelText("Quoted context")).toHaveTextContent("quoted answer");
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onQuoteSend).toHaveBeenCalledWith("", [expect.objectContaining({
      media: expect.objectContaining({ name: "draft.png" }),
    })], { quotedContext: "quoted answer" });
  });

  it("keeps a second tab's saved draft when the first tab sends", async () => {
    const key = "websocket:shared";
    const composer = () => <ThreadComposer draftKey={key} draftStore={new ComposerDraftStore()} persistDraft onSend={() => true} />;
    const first = render(composer());
    const second = render(composer());
    fireEvent.change(within(first.container).getByRole("textbox"), { target: { value: "send this" } });
    fireEvent.change(within(second.container).getByRole("textbox"), { target: { value: "still editing" } });
    fireEvent.click(within(first.container).getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(within(first.container).getByRole("textbox")).toHaveValue(""));
    second.unmount();
    const refreshed = render(composer());
    expect(within(refreshed.container).getByRole("textbox")).toHaveValue("still editing");
  });

  it("clears only accepted unchanged drafts and preserves newer drafts edited during an async send", async () => {
    for (const accepted of [true, false]) {
      resetComposerTest();
      const draftStore = new ComposerDraftStore();
      const composer = (key: string) => <ThreadComposer key={key} draftKey={key} draftStore={draftStore} onSend={() => accepted} />;
      const view = render(composer("chat-a"));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "send me" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      view.rerender(composer("chat-b"));
      view.rerender(composer("chat-a"));
      expect(screen.getByLabelText("Message input"), `accepted=${accepted}`).toHaveValue(accepted ? "" : "send me");
    }

    for (const attachment of [false, true]) {
      resetComposerTest();
      mockBlobUrls();
      const draftStore = new ComposerDraftStore();
      let resolveSend!: (accepted: boolean) => void;
      const onSend = vi.fn(() => new Promise<boolean>((resolve) => { resolveSend = resolve; }));
      const composer = (key: string) => <ThreadComposer key={key} draftKey={key} draftStore={draftStore} persistDraft onSend={onSend} />;
      const view = render(composer("unchanged-draft"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "send once" } });
      if (attachment) {
        fireEvent.change(view.container.querySelector('input[type="file"]')!, {
          target: { files: [new File(["image"], "draft.png", { type: "image/png" })] },
        });
        await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      view.rerender(composer("other-draft"));
      view.rerender(composer("unchanged-draft"));
      expect(screen.getByRole("textbox"), `attachment=${attachment}`).toHaveValue("send once");
      if (attachment) await screen.findByRole("img", { name: "draft.png" });
      fireEvent.click(screen.getByRole("textbox"));
      await act(async () => resolveSend(true));
      view.unmount();
      expect(new ComposerDraftStore().get("unchanged-draft", true), `attachment=${attachment}`).toBeUndefined();
    }

    resetComposerTest();
    const newerStore = new ComposerDraftStore();
    let resolveNewer!: (accepted: boolean) => void;
    const onNewerSend = vi.fn(() => new Promise<boolean>((resolve) => { resolveNewer = resolve; }));
    const newerComposer = (key: string) => <ThreadComposer key={key} draftKey={key} draftStore={newerStore} onSend={onNewerSend} />;
    const newerView = render(newerComposer("chat-a"));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "first" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    newerView.rerender(newerComposer("chat-b"));
    newerView.rerender(newerComposer("chat-a"));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "newer draft" } });
    await act(async () => resolveNewer(true));
    newerView.rerender(newerComposer("chat-b"));
    newerView.rerender(newerComposer("chat-a"));
    expect(screen.getByLabelText("Message input")).toHaveValue("newer draft");
  });

  it("coalesces rapid keystroke persistence off layout commit, never resurrects sent drafts, and flushes on pagehide", () => {
    vi.useFakeTimers();
    const key = "websocket:debounced-composer";
    const storageKey = `nanobot.composer-draft.v1.${key}`;
    const draftStore = new ComposerDraftStore();
    const onSend = vi.fn(() => true);
    const setItem = vi.spyOn(window.localStorage, "setItem");

    render(<ThreadComposer draftKey={key} draftStore={draftStore} persistDraft onSend={onSend} />);
    const input = screen.getByLabelText("Message input");

    let typed = "";
    for (const ch of "hello test") {
      typed += ch;
      fireEvent.change(input, { target: { value: typed } });
      expect(draftStore.get(key)?.text).toBe(typed);
    }
    expect(setItem).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS); });
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(new ComposerDraftStore().get(key, true)?.text).toBe("hello test");

    // Edit and immediately send before debounce expires: removes saved draft and never resurrects.
    setItem.mockClear();
    fireEvent.change(input, { target: { value: "hello test updated" } });
    expect(draftStore.get(key)?.text).toBe("hello test updated");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("hello test updated", undefined, undefined);
    expect(draftStore.get(key)).toBeUndefined();
    expect(window.localStorage.getItem(storageKey)).toBeNull();
    act(() => { vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS * 2); });
    expect(setItem).not.toHaveBeenCalled();
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();

    // Pending draft flushes synchronously on pagehide before reload/tab close.
    fireEvent.change(input, { target: { value: "reload safe" } });
    expect(setItem).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(new ComposerDraftStore().get(key, true)?.text).toBe("reload safe");
  });

  it("handles /trigger classification, model-setup toast prompts, and offline blocking/degradation", () => {
    const onTriggerSend = vi.fn();
    const triggerCommands = [
      ...COMMANDS,
      {
        command: "/trigger", title: "Create local trigger", description: "Create a local CLI trigger.",
        icon: "zap", argHint: "<name>", lifecycle: "side_channel" as const, acceptsArgs: true,
      },
    ];
    const triggerView = render(<ThreadComposer onSend={onTriggerSend} slashCommands={triggerCommands} />);
    const triggerInput = screen.getByLabelText("Message input");
    fireEvent.change(triggerInput, { target: { value: "/trigger Release monitor" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onTriggerSend).toHaveBeenLastCalledWith("/trigger Release monitor", undefined, { sideChannel: true, createLocalTrigger: true });
    fireEvent.change(triggerInput, { target: { value: "/trigger" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onTriggerSend).toHaveBeenLastCalledWith("/trigger", undefined, { sideChannel: true });
    fireEvent.change(triggerInput, { target: { value: "/inspect now" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onTriggerSend).toHaveBeenLastCalledWith("/inspect now", undefined, { sideChannel: true });
    triggerView.rerender(<ThreadComposer onSend={onTriggerSend} slashCommands={triggerCommands} quotedContext="Earlier reply" />);
    fireEvent.change(triggerInput, { target: { value: "/trigger Release monitor" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onTriggerSend).toHaveBeenLastCalledWith("/trigger Release monitor", undefined, {
      quotedContext: "Earlier reply", sideChannel: true, createLocalTrigger: true,
    });

    resetComposerTest();
    const onSetupSend = vi.fn();
    const onModelBadgeClick = vi.fn();
    const setupView = render(
      <ThreadComposer onSend={onSetupSend} modelNeedsSetup modelLabel="Set up model" onModelBadgeClick={onModelBadgeClick} />,
      { wrapper: ToastProvider },
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const setupInput = screen.getByLabelText("Message input");
    fireEvent.change(setupInput, { target: { value: "Hello nanobot" } });
    fireEvent.keyDown(setupInput, { key: "Enter" });
    expect(onSetupSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("Set up a model before sending.");
    expect(screen.getByRole("button", { name: "Set up model" })).toHaveAttribute("data-setup-feedback", "true");
    fireEvent.click(screen.getByRole("button", { name: "Open model settings" }));
    expect(onModelBadgeClick).toHaveBeenCalledOnce();
    setupView.rerender(<ThreadComposer onSend={onSetupSend} modelNeedsSetup={false} modelLabel="gpt-4o" />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    resetComposerTest();
    const onDisabledSend = vi.fn();
    render(<ThreadComposer onSend={onDisabledSend} modelNeedsSetup modelLabel="Set up model" onModelBadgeClick={vi.fn()} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByTestId("composer-send-disabled-trigger"));
    expect(onDisabledSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("Set up a model before sending.");

    resetComposerTest();
    const onOfflineSend = vi.fn();
    const offlineView = render(<ThreadComposer onSend={onOfflineSend} connectionOffline blockSendWhileOffline />, { wrapper: ToastProvider });
    const offlineInput = screen.getByLabelText("Message input");
    fireEvent.change(offlineInput, { target: { value: "Are you there?" } });
    fireEvent.keyDown(offlineInput, { key: "Enter" });
    expect(onOfflineSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Gateway disconnected. Waiting to reconnect…");
    offlineView.rerender(<ThreadComposer onSend={onOfflineSend} connectionOffline blockSendWhileOffline={false} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toHaveAttribute("data-offline-degraded", "true");
  });

  it("aligns highlight overlay scrollbar/casing, handles IME voice & keyCode 229, palette a11y/Shift+Tab, /stop with attachments, quote preservation, and locked workspace error toasts", async () => {
    const onSend = vi.fn();
    const onStop = vi.fn();
    const onQuotedContextChange = vi.fn();
    const { container } = render(
      <ThreadComposer
        onSend={onSend}
        onStop={onStop}
        isStreaming
        slashCommands={COMMANDS}
        cliApps={CLI_APPS}
        quotedContext="Keep this quote"
        onQuotedContextChange={onQuotedContextChange}
        onTranscribeAudio={vi.fn(async () => "voice")}
      />,
      { wrapper: ToastProvider },
    );
    const input = screen.getByRole("textbox", { name: "Message input" });

    // NAN-830: leading spaces and uppercase slash command mirror textarea verbatim with matching scroll geometry.
    fireEvent.change(input, { target: { value: "  /INSPECT now", selectionStart: 14 } });
    const overlay = container.querySelector<HTMLElement>(".composer-inline-overlay");
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).toBe("  /INSPECT now");
    expect(overlay).toHaveClass("composer-inline-overlay", "overflow-x-hidden", "overflow-y-auto");
    expect(screen.getByTestId("composer-slash-command")).toHaveTextContent("/INSPECT");

    // NAN-837: combobox ARIA on textbox, Shift+Tab does not accept palette completion, keyCode 229 Enter ignored.
    fireEvent.change(input, { target: { value: "/ins", selectionStart: 4 } });
    const listbox = screen.getByRole("listbox", { name: "Slash commands" });
    expect(input).toHaveAttribute("aria-haspopup", "listbox");
    expect(input).toHaveAttribute("aria-autocomplete", "list");
    expect(input).toHaveAttribute("aria-expanded", "true");
    expect(input).toHaveAttribute("aria-controls", listbox.id);
    expect(input).toHaveAttribute("aria-activedescendant", screen.getByRole("option", { name: /\/inspect/i }).id);
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(input).toHaveValue("/ins");
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(input).toHaveValue("/ins");
    expect(onSend).not.toHaveBeenCalled();

    // NAN-837: side-channel slash command preserves quotedContext instead of wiping it.
    fireEvent.change(input, { target: { value: "/inspect 5", selectionStart: 10 } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("/inspect 5", undefined, { sideChannel: true });
    expect(onQuotedContextChange).not.toHaveBeenCalledWith(null);

    // NAN-837: /stop with staged attachment still invokes onStop without sending literal "/stop" or dropping the attachment.
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [new File(["img"], "keep.png", { type: "image/png" })] } });
    });
    expect(screen.getByTestId("composer-chip")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "/stop", selectionStart: 5 } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("composer-chip")).toBeInTheDocument();

    // NAN-832: IME provisional input immediately flips Mic to Send without starting phantom recording.
    resetComposerTest();
    const { getUserMedia } = mockVoiceRecorder();
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "phantom")} />);
    const imeInput = screen.getByLabelText("Message input");
    const micButton = screen.getByRole("button", { name: "Voice input" });
    fireEvent.pointerDown(micButton, { button: 0, pointerId: 1, pointerType: "mouse" });
    fireEvent.compositionStart(imeInput);
    fireEvent.change(imeInput, { target: { value: "ni" } });
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 180)); });
    expect(getUserMedia).not.toHaveBeenCalled();

    // NAN-842: workspaceError surfaces via shared Error Toast even when workspaceProjectLocked hides the picker.
    resetComposerTest();
    const lockedScope: WorkspaceScopePayload = { project_path: "/srv/workspace", access_mode: "restricted" };
    render(
      <ThreadComposer
        onSend={vi.fn()}
        workspaceScope={lockedScope}
        workspaceDefaultScope={lockedScope}
        workspaceProjectLocked
        workspaceError="Failed to switch workspace access mode."
        onWorkspaceScopeChange={vi.fn()}
      />,
      { wrapper: ToastProvider },
    );
    const workspaceAlert = screen.getByRole("alert");
    expect(workspaceAlert).toHaveTextContent("Failed to switch workspace access mode.");
    expect(workspaceAlert.closest("[data-toast-tone=error]")).not.toBeNull();
  });
});
