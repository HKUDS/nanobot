import { act, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMANDS, mockBlobUrls, resetComposerTest, mockVoiceRecorder, stubCoarsePointer, CLI_APPS, session } from "./thread-composer-fixtures";

function advanceVoiceCapture(ms = 700): void {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + ms);
}
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { encodeImage } from "@/lib/imageEncode";
import { ToastProvider } from "@/components/ui/toast";
import { COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS, ComposerDraftStore } from "@/lib/composer-draft";
import type { ChatSummary, WorkspaceScopePayload } from "@/lib/types";

afterEach(resetComposerTest);

describe("ThreadComposer", () => {
  it("keeps Stop visible while typing, unifies Enter/click queueing with explicit steer, supports coarse touch queueing, and handles side-channel/encoding stop", () => {
    const onStopOnly = vi.fn();
    render(<ThreadComposer onSend={vi.fn()} onStop={onStopOnly} isStreaming placeholder="Type your message..." />);
    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    expect(onStopOnly).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Send message" })).not.toBeInTheDocument();

    resetComposerTest();
    const onSwitchSend = vi.fn();
    const onSwitchStop = vi.fn();
    render(<ThreadComposer onSend={onSwitchSend} onStop={onSwitchStop} isStreaming placeholder="Type your message..." />);
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    const switchInput = screen.getByLabelText("Message input");
    fireEvent.change(switchInput, { target: { value: "one more thing: " } });
    expect(screen.getByRole("button", { name: "Stop response" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Queue for next turn" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send into current turn" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    expect(onSwitchStop).toHaveBeenCalledTimes(1);
    expect(switchInput).toHaveValue("one more thing: ");
    fireEvent.click(screen.getByRole("button", { name: "Queue for next turn" }));
    expect(onSwitchSend).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("one more thing:");
    expect(switchInput).toHaveValue("");
    fireEvent.change(switchInput, { target: { value: "steer immediately" } });
    fireEvent.click(screen.getByRole("button", { name: "Send into current turn" }));
    expect(onSwitchSend).toHaveBeenCalledWith("steer immediately", undefined, { continueActiveTurn: true });
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("one more thing:");

    resetComposerTest();
    stubCoarsePointer();
    const onCoarseSend = vi.fn();
    const onCoarseStop = vi.fn();
    render(<ThreadComposer onSend={onCoarseSend} onStop={onCoarseStop} isStreaming placeholder="Type your message..." />);
    const coarseInput = screen.getByLabelText("Message input");
    fireEvent.change(coarseInput, { target: { value: "hold on, actually…" } });
    const keyEvent = createEvent.keyDown(coarseInput, { key: "Enter" });
    fireEvent(coarseInput, keyEvent);
    expect(keyEvent.defaultPrevented).toBe(false);
    expect(onCoarseSend).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Stop response" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Queue for next turn" }));
    expect(onCoarseSend).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("hold on, actually…");
    fireEvent.change(coarseInput, { target: { value: "steer on touch" } });
    fireEvent.click(screen.getByRole("button", { name: "Send into current turn" }));
    expect(onCoarseSend).toHaveBeenCalledWith("steer on touch", undefined, { continueActiveTurn: true });
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("hold on, actually…");

    resetComposerTest();
    const onSteerKeepQueue = vi.fn();
    render(<ThreadComposer onSend={onSteerKeepQueue} onStop={vi.fn()} isStreaming />);
    const steerInput = screen.getByLabelText("Message input");
    fireEvent.change(steerInput, { target: { value: "waiting guidance" } });
    fireEvent.keyDown(steerInput, { key: "Enter" });
    fireEvent.change(steerInput, { target: { value: "send this now" } });
    fireEvent.click(screen.getByRole("button", { name: "Send into current turn" }));
    expect(onSteerKeepQueue).toHaveBeenCalledWith("send this now", undefined, { continueActiveTurn: true });
    expect(onSteerKeepQueue).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("waiting guidance");

    resetComposerTest();
    const onSideChannel = vi.fn();
    render(<ThreadComposer onSend={onSideChannel} onStop={vi.fn()} isStreaming slashCommands={COMMANDS} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/inspect 5" } });
    expect(screen.getByRole("button", { name: "Stop response" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSideChannel).toHaveBeenCalledWith("/inspect 5", undefined, { sideChannel: true });

    resetComposerTest();
    vi.mocked(encodeImage).mockReturnValueOnce(new Promise(() => {}));
    const onEncodingStop = vi.fn();
    const encView = render(<ThreadComposer onSend={vi.fn()} onStop={onEncodingStop} isStreaming />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "unfinished draft" } });
    fireEvent.change(encView.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "photo.png", { type: "image/png" })] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    expect(onEncodingStop).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("Message input")).toHaveValue("unfinished draft");
  });

  it("queues plain guidance and slash-prefixed text while immediately dispatching registered commands", () => {
    const onPlainSend = vi.fn();
    render(<ThreadComposer onSend={onPlainSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const plainInput = screen.getByLabelText("Message input");
    expect(plainInput).toHaveAttribute("placeholder", "Type your message...");
    fireEvent.change(plainInput, { target: { value: "keep the UI minimal" } });
    fireEvent.keyDown(plainInput, { key: "Enter" });
    expect(onPlainSend).not.toHaveBeenCalled();
    expect(plainInput).toHaveValue("");
    expect(screen.getByText("keep the UI minimal")).toBeInTheDocument();
    expect(screen.getByText("Waiting to send")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onPlainSend).toHaveBeenCalledWith("keep the UI minimal", undefined, { continueActiveTurn: true });
    expect(screen.queryByText("keep the UI minimal")).not.toBeInTheDocument();

    for (const content of ["/tmp", "/home/user/project", "/stop/config.json", "/neaw"]) {
      resetComposerTest();
      const onSend = vi.fn();
      const composer = (isStreaming: boolean) => <ThreadComposer onSend={onSend} isStreaming={isStreaming} slashCommands={COMMANDS} />;
      const { rerender } = render(composer(true));
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: content } });
      expect(screen.queryByTestId("composer-slash-command"), content).not.toBeInTheDocument();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend, content).not.toHaveBeenCalled();
      expect(screen.getByRole("group", { name: "Waiting to send" }), content).toHaveTextContent(content);
      rerender(composer(false));
      expect(onSend, content).toHaveBeenCalledTimes(1);
      expect(onSend, content).toHaveBeenCalledWith(content);
      expect(screen.queryByRole("group", { name: "Waiting to send" }), content).not.toBeInTheDocument();
    }

    for (const content of ["/inspect 5", "/stop now", "/STOP@nanobot now"]) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} isStreaming slashCommands={COMMANDS} />);
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: content } });
      fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
      expect(onSend, content).toHaveBeenCalledTimes(1);
      expect(onSend.mock.calls[0][0], content).toBe(content);
      expect(screen.queryByRole("group", { name: "Waiting to send" }), content).not.toBeInTheDocument();
    }
  });

  it("never flushes queued items on empty-composer Enter, keeps stop pause and voice guard, and dispatches discrete items FIFO", async () => {
    const onEmptyEnterSend = vi.fn();
    render(<ThreadComposer onSend={onEmptyEnterSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const emptyInput = screen.getByLabelText("Message input");
    emptyInput.focus();
    fireEvent.change(emptyInput, { target: { value: "stay queued on empty enter" } });
    fireEvent.keyDown(emptyInput, { key: "Enter" });
    expect(onEmptyEnterSend).not.toHaveBeenCalled();
    expect(emptyInput).toHaveValue("");
    expect(screen.getByText("stay queued on empty enter")).toBeInTheDocument();
    fireEvent.keyDown(emptyInput, { key: "Enter", repeat: true });
    fireEvent.keyDown(emptyInput, { key: "Enter" });
    expect(onEmptyEnterSend).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("stay queued on empty enter");
    const sendNow = screen.getByRole("button", { name: "Send now" });
    sendNow.focus();
    await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
    expect(sendNow).toHaveFocus();
    fireEvent.click(sendNow);
    expect(onEmptyEnterSend).toHaveBeenCalledWith("stay queued on empty enter", undefined, { continueActiveTurn: true });
    expect(onEmptyEnterSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("stay queued on empty enter")).not.toBeInTheDocument();

    resetComposerTest();
    mockVoiceRecorder();
    const onVoiceSend = vi.fn();
    let finishTranscription!: (text: string) => void;
    const onTranscribeAudio = vi.fn(() => new Promise<string>((resolve) => { finishTranscription = resolve; }));
    render(<ThreadComposer onSend={onVoiceSend} onStop={vi.fn()} onTranscribeAudio={onTranscribeAudio} isStreaming placeholder="Type your message..." />);
    const voiceInput = screen.getByLabelText("Message input");
    fireEvent.change(voiceInput, { target: { value: "keep this queued" } });
    fireEvent.keyDown(voiceInput, { key: "Enter" });
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    expect(voiceInput).toHaveFocus();
    fireEvent.keyDown(voiceInput, { key: "Enter" });
    expect(onVoiceSend).not.toHaveBeenCalled();
    expect(screen.getByText("keep this queued")).toBeInTheDocument();
    advanceVoiceCapture();
    fireEvent.keyUp(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    await waitFor(() => expect(onTranscribeAudio).toHaveBeenCalled());
    fireEvent.keyDown(voiceInput, { key: "Enter" });
    expect(onVoiceSend).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("keep this queued");
    await act(async () => { finishTranscription("voice guidance"); });
    expect(voiceInput).toHaveValue("voice guidance");

    resetComposerTest();
    const onPausedSend = vi.fn();
    const onPausedStop = vi.fn();
    const pausedView = render(<ThreadComposer onSend={onPausedSend} onStop={onPausedStop} isStreaming placeholder="Type your message..." />);
    const pausedInput = screen.getByLabelText("Message input");
    fireEvent.change(pausedInput, { target: { value: "keep this queued" } });
    fireEvent.keyDown(pausedInput, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    expect(onPausedStop).toHaveBeenCalledTimes(1);
    expect(onPausedSend).not.toHaveBeenCalled();
    expect(screen.getByText("keep this queued")).toBeInTheDocument();
    pausedView.rerender(<ThreadComposer onSend={onPausedSend} onStop={onPausedStop} isStreaming={false} placeholder="Type your message..." />);
    pausedView.rerender(<ThreadComposer onSend={onPausedSend} onStop={onPausedStop} isStreaming placeholder="Type your message..." />);
    expect(onPausedSend).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
    expect(onPausedSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onPausedSend).toHaveBeenCalledTimes(1);
    expect(onPausedSend).toHaveBeenCalledWith("keep this queued", undefined, { continueActiveTurn: true });

    for (const interaction of ["refocusing", "clearing edits"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "leave this queued" } });
      fireEvent.keyDown(input, { key: "Enter" });
      if (interaction === "refocusing") { fireEvent.blur(input); fireEvent.focus(input); }
      else { fireEvent.change(input, { target: { value: "x" } }); fireEvent.change(input, { target: { value: "" } }); }
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend, interaction).not.toHaveBeenCalled();
      expect(screen.getByRole("group", { name: "Waiting to send" }), interaction).toHaveTextContent("leave this queued");
      fireEvent.click(screen.getByRole("button", { name: "Send now" }));
      expect(onSend, interaction).toHaveBeenCalledTimes(1);
      expect(onSend, interaction).toHaveBeenCalledWith("leave this queued", undefined, { continueActiveTurn: true });
      expect(screen.queryByRole("group", { name: "Waiting to send" }), interaction).not.toBeInTheDocument();
    }

    for (const modifier of ["shiftKey", "altKey", "ctrlKey", "metaKey"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} isStreaming />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "waiting guidance" } });
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.keyDown(input, { key: "Enter", [modifier]: true });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend, modifier).not.toHaveBeenCalled();
      expect(screen.getByRole("group", { name: "Waiting to send" }), modifier).toHaveTextContent("waiting guidance");
    }

    resetComposerTest();
    const onImeSend = vi.fn();
    render(<ThreadComposer onSend={onImeSend} isStreaming />);
    const imeInput = screen.getByLabelText("Message input");
    fireEvent.change(imeInput, { target: { value: "waiting guidance" } });
    fireEvent.keyDown(imeInput, { key: "Enter" });
    fireEvent.compositionStart(imeInput);
    fireEvent.keyDown(imeInput, { key: "Enter", isComposing: true });
    expect(onImeSend).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("waiting guidance");
    fireEvent.compositionEnd(imeInput, { data: "" });
    fireEvent.keyDown(imeInput, { key: "Enter" });
    expect(onImeSend).not.toHaveBeenCalled();

    resetComposerTest();
    const onFlushSend = vi.fn();
    const flushView = render(<ThreadComposer onSend={onFlushSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const flushInput = screen.getByLabelText("Message input");
    fireEvent.change(flushInput, { target: { value: "first follow-up" } });
    fireEvent.keyDown(flushInput, { key: "Enter" });
    fireEvent.change(flushInput, { target: { value: "second follow-up" } });
    fireEvent.keyDown(flushInput, { key: "Enter" });
    const queue = screen.getByRole("group", { name: "Waiting to send" });
    expect(queue).toHaveClass("composer-status-strip", "mx-3");
    expect(queue.parentElement?.className).toContain("group/composer");
    expect(within(queue).getByTestId("queued-prompt-count")).toHaveTextContent("2");
    const items = within(queue).getAllByTestId("queued-prompt-item");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("first follow-up");
    expect(items[1]).toHaveTextContent("second follow-up");
    expect(within(queue).getAllByRole("button", { name: "Edit message" })).toHaveLength(2);
    expect(within(queue).getAllByRole("button", { name: "Send now" })).toHaveLength(2);
    expect(within(queue).getAllByRole("button", { name: "Delete message" })).toHaveLength(2);
    flushView.rerender(<ThreadComposer onSend={onFlushSend} onStop={vi.fn()} isStreaming={false} placeholder="Type your message..." />);
    await waitFor(() => expect(onFlushSend).toHaveBeenCalledWith("first follow-up"));
    expect(onFlushSend).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("second follow-up");
    flushView.rerender(<ThreadComposer onSend={onFlushSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    flushView.rerender(<ThreadComposer onSend={onFlushSend} onStop={vi.fn()} isStreaming={false} placeholder="Type your message..." />);
    await waitFor(() => expect(onFlushSend).toHaveBeenCalledTimes(2));
    expect(onFlushSend).toHaveBeenLastCalledWith("second follow-up");
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
  });

  it("edits queued guidance with focus/caret restoration, edits inline without clobbering active drafts, queues images, and deletes individual items across remounts", async () => {
    const onEditSend = vi.fn();
    const editView = render(<ThreadComposer onSend={onEditSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const editInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(editInput, { target: { value: "rough follow-up" } });
    fireEvent.keyDown(editInput, { key: "Enter" });
    const setSelection = editInput.setSelectionRange.bind(editInput);
    const focusedSelections: boolean[] = [];
    vi.spyOn(editInput, "setSelectionRange").mockImplementation((start, end, direction) => {
      focusedSelections.push(document.activeElement === editInput);
      setSelection(start, end, direction);
    });
    await userEvent.click(screen.getByRole("button", { name: "Edit message" }));
    await waitFor(() => expect(editInput).toHaveFocus());
    expect(focusedSelections).toEqual([true]);
    expect(editInput.selectionStart).toBe("rough follow-up".length);
    expect(editInput).toHaveValue("rough follow-up");
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    fireEvent.change(editInput, { target: { value: "polished follow-up" } });
    fireEvent.keyDown(editInput, { key: "Enter" });
    editView.rerender(<ThreadComposer onSend={onEditSend} onStop={vi.fn()} isStreaming={false} placeholder="Type your message..." />);
    await waitFor(() => expect(onEditSend).toHaveBeenCalledWith("polished follow-up"));

    resetComposerTest();
    const onInlineSend = vi.fn();
    const inlineView = render(<ThreadComposer onSend={onInlineSend} isStreaming />);
    const inlineInput = screen.getByLabelText("Message input");
    for (const text of ["first follow-up", "second follow-up"]) {
      fireEvent.change(inlineInput, { target: { value: text } });
      fireEvent.keyDown(inlineInput, { key: "Enter" });
    }
    fireEvent.change(inlineInput, { target: { value: "third active draft" } });
    const queuedItems = screen.getAllByTestId("queued-prompt-item");
    fireEvent.click(within(queuedItems[0]).getByRole("button", { name: "Edit message" }));
    expect(inlineInput).toHaveValue("third active draft");
    const inlineEditor = within(queuedItems[0]).getByRole("textbox", { name: "Edit message" });
    expect(inlineEditor).toHaveValue("first follow-up");
    fireEvent.change(inlineEditor, { target: { value: "first edited inline" } });
    const secondRow = within(queuedItems[1]);
    fireEvent.click(secondRow.getByRole("button", { name: "Edit message" }));
    expect(within(queuedItems[0]).getByRole("textbox", { name: "Edit message" })).toHaveValue("first edited inline");
    expect(secondRow.getByRole("button", { name: "Send now" })).toBeDisabled();
    fireEvent.click(within(queuedItems[0]).getByRole("button", { name: "Save" }));
    expect(secondRow.getByRole("button", { name: "Edit message" })).toBeEnabled();
    expect(secondRow.getByRole("button", { name: "Send now" })).toBeEnabled();
    expect(inlineInput).toHaveValue("third active draft");
    expect(screen.getAllByTestId("queued-prompt-item")[0]).toHaveTextContent("first edited inline");
    expect(screen.getAllByTestId("queued-prompt-item")[1]).toHaveTextContent("second follow-up");
    fireEvent.click(within(screen.getAllByTestId("queued-prompt-item")[1]).getByRole("button", { name: "Delete message" }));
    expect(screen.getAllByTestId("queued-prompt-item")).toHaveLength(1);
    inlineView.rerender(<ThreadComposer onSend={onInlineSend} />);
    expect(onInlineSend).toHaveBeenCalledTimes(1);
    expect(onInlineSend).toHaveBeenCalledWith("first edited inline");
    expect(inlineInput).toHaveValue("third active draft");

    resetComposerTest();
    mockBlobUrls();
    const onImgSend = vi.fn();
    const imgView = render(<ThreadComposer onSend={onImgSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const imgInput = screen.getByLabelText("Message input");
    const fileInput = imgView.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(fileInput, { target: { files: [new File(["image"], "draft.png", { type: "image/png" })] } });
    await screen.findByRole("img", { name: "draft.png" });
    fireEvent.change(imgInput, { target: { value: "look at this" } });
    fireEvent.keyDown(imgInput, { key: "Enter" });
    expect(onImgSend).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toBeInTheDocument();
    expect(screen.getByText("look at this")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    expect(imgInput).toHaveValue("look at this");
    expect(screen.getByRole("img", { name: "draft.png" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    fireEvent.keyDown(imgInput, { key: "Enter" });
    imgView.rerender(<ThreadComposer onSend={onImgSend} onStop={vi.fn()} isStreaming={false} placeholder="Type your message..." />);
    await waitFor(() => expect(onImgSend).toHaveBeenCalledWith("look at this", [expect.objectContaining({
      media: expect.objectContaining({ data_url: "data:image/png;base64,aW1hZ2U=", name: "draft.png" }),
    })]));

    resetComposerTest();
    const onDeleteSend = vi.fn();
    const first = render(<ThreadComposer onSend={onDeleteSend} isStreaming pendingQueueKey="chat-a" />);
    const delInput = screen.getByLabelText("Message input");
    for (const text of ["1", "2"]) {
      fireEvent.change(delInput, { target: { value: text } });
      fireEvent.keyDown(delInput, { key: "Enter" });
    }
    fireEvent.click(within(screen.getAllByTestId("queued-prompt-item")[0]).getByRole("button", { name: "Delete message" }));
    first.unmount();
    const second = render(<ThreadComposer onSend={onDeleteSend} pendingQueueKey="chat-a" />);
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("2");
    fireEvent.click(screen.getByRole("button", { name: "Delete message" }));
    second.unmount();
    render(<ThreadComposer onSend={onDeleteSend} pendingQueueKey="chat-a" />);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    expect(onDeleteSend).not.toHaveBeenCalled();
  });

  it("isolates and persists queued guidance per session across switches, turn confirmation, stops, rejections, legacy drafts, and temp chats", async () => {
    const sendA = vi.fn();
    const sendB = vi.fn();
    const switchView = render(<ThreadComposer onSend={sendA} isStreaming pendingQueueKey="chat-a" />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "follow-up for A" } });
    fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
    expect(screen.getByText("follow-up for A")).toBeInTheDocument();
    expect(sendA).not.toHaveBeenCalled();
    switchView.rerender(<ThreadComposer onSend={sendB} isStreaming={false} pendingQueueKey="chat-b" />);
    expect(sendB).not.toHaveBeenCalled();
    expect(screen.queryByText("follow-up for A")).not.toBeInTheDocument();
    switchView.rerender(<ThreadComposer onSend={sendA} isStreaming pendingQueueKey="chat-a" />);
    expect(screen.getByText("follow-up for A")).toBeInTheDocument();
    expect(sendA).not.toHaveBeenCalled();
    switchView.rerender(<ThreadComposer onSend={sendA} isStreaming={false} pendingQueueKey="chat-a" />);
    expect(sendA).toHaveBeenCalledTimes(1);
    expect(sendA).toHaveBeenCalledWith("follow-up for A");
    expect(sendB).not.toHaveBeenCalled();

    resetComposerTest();
    const onPersistSend = vi.fn();
    const persistView = render(<ThreadComposer onSend={onPersistSend} onStop={vi.fn()} isStreaming pendingQueueKey="chat-a" placeholder="Type your message..." />);
    const persistInput = screen.getByLabelText("Message input");
    fireEvent.change(persistInput, { target: { value: "remember this follow-up" } });
    fireEvent.keyDown(persistInput, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    fireEvent.change(persistInput, { target: { value: "remember this edited follow-up" } });
    fireEvent.keyDown(persistInput, { key: "Enter" });
    expect(screen.getByText("remember this edited follow-up")).toBeInTheDocument();
    persistView.rerender(<ThreadComposer onSend={onPersistSend} onStop={vi.fn()} isStreaming pendingQueueKey="chat-b" placeholder="Type your message..." />);
    await waitFor(() => expect(screen.queryByText("remember this edited follow-up")).not.toBeInTheDocument());
    persistView.rerender(<ThreadComposer onSend={onPersistSend} onStop={vi.fn()} isStreaming pendingQueueKey="chat-a" placeholder="Type your message..." />);
    expect(await screen.findByText("remember this edited follow-up")).toBeInTheDocument();
    persistView.unmount();
    const remount = render(<ThreadComposer onSend={onPersistSend} onStop={vi.fn()} isStreaming pendingQueueKey="chat-a" placeholder="Type your message..." />);
    expect(await screen.findByText("remember this edited follow-up")).toBeInTheDocument();
    expect(onPersistSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onPersistSend).toHaveBeenCalledTimes(1);
    expect(onPersistSend).toHaveBeenCalledWith("remember this edited follow-up", undefined, { continueActiveTurn: true });
    remount.unmount();
    render(<ThreadComposer onSend={onPersistSend} onStop={vi.fn()} isStreaming pendingQueueKey="chat-a" placeholder="Type your message..." />);
    await waitFor(() => expect(screen.queryByText("remember this edited follow-up")).not.toBeInTheDocument());

    resetComposerTest();
    let acceptDelivery!: (accepted: boolean) => void;
    const delivery = new Promise<boolean>((resolve) => { acceptDelivery = resolve; });
    const onTurnSend = vi.fn().mockReturnValueOnce(delivery).mockReturnValue(true);
    const turnFirst = render(<ThreadComposer onSend={onTurnSend} isStreaming activeTurnId="turn-a" pendingQueueKey="chat-a" />);
    const turnInput = screen.getByLabelText("Message input");
    for (const text of ["first follow-up", "second follow-up"]) {
      fireEvent.change(turnInput, { target: { value: text } });
      fireEvent.keyDown(turnInput, { key: "Enter" });
    }
    turnFirst.unmount();
    const otherSend = vi.fn();
    const other = render(<ThreadComposer onSend={otherSend} pendingQueueKey="chat-b" completedTurnIds={["turn-a"]} />);
    expect(otherSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    other.unmount();
    const returned = render(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={[]} />);
    expect(screen.getAllByTestId("queued-prompt-item")[0]).toHaveTextContent("first follow-up");
    expect(screen.getAllByTestId("queued-prompt-item")[1]).toHaveTextContent("second follow-up");
    expect(onTurnSend).not.toHaveBeenCalled();
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-other"]} />);
    expect(onTurnSend).not.toHaveBeenCalled();
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    await waitFor(() => expect(onTurnSend).toHaveBeenCalledWith("first follow-up"));
    for (let update = 0; update < 3; update += 1) {
      returned.rerender(<ThreadComposer onSend={(...args) => onTurnSend(...args)} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    }
    expect(onTurnSend).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("button", { name: "Send now" })[0]).toBeDisabled();
    await act(async () => { acceptDelivery(true); await delivery; });
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("second follow-up");
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" isStreaming activeTurnId="turn-next" completedTurnIds={["turn-a"]} />);
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a", "turn-next"]} />);
    await waitFor(() => expect(onTurnSend).toHaveBeenCalledTimes(2));
    expect(onTurnSend).toHaveBeenLastCalledWith("second follow-up");
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    returned.unmount();
    render(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a", "turn-next"]} />);
    expect(onTurnSend).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();

    for (const entrypoint of ["button", "palette"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const onStop = vi.fn();
      const view = render(<ThreadComposer onSend={onSend} onStop={onStop} isStreaming activeTurnId="turn-a" pendingQueueKey="chat-a" slashCommands={COMMANDS} />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "keep for later" } });
      fireEvent.keyDown(input, { key: "Enter" });
      if (entrypoint === "button") fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
      else {
        fireEvent.change(input, { target: { value: "/sto" } });
        fireEvent.click(screen.getByRole("option", { name: /\/stop/i }));
      }
      expect(onStop, entrypoint).toHaveBeenCalledTimes(1);
      view.rerender(<ThreadComposer onSend={onSend} onStop={onStop} isStreaming stopPending activeTurnId="turn-a" pendingQueueKey="chat-a" />);
      expect(screen.getByRole("button", { name: "Stop response" }), entrypoint).toBeDisabled();
      expect(screen.getByRole("button", { name: "Send now" }), entrypoint).toBeDisabled();
      view.unmount();
      const ret = render(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
      expect(screen.getByText("keep for later"), entrypoint).toBeInTheDocument();
      expect(onSend, entrypoint).not.toHaveBeenCalled();
      ret.rerender(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" isStreaming activeTurnId="turn-other-pane" completedTurnIds={["turn-a"]} />);
      ret.rerender(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a", "turn-other-pane"]} />);
      expect(onSend, entrypoint).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Send now" }));
      expect(onSend, entrypoint).toHaveBeenCalledTimes(1);
      expect(onSend, entrypoint).toHaveBeenCalledWith("keep for later");
    }

    resetComposerTest();
    mockBlobUrls();
    let rejectDelivery!: (error: Error) => void;
    const rejectPromise = new Promise<boolean>((_resolve, reject) => { rejectDelivery = reject; });
    const onRejectRetry = vi.fn().mockReturnValue(rejectPromise);
    const rejectFirst = render(<ThreadComposer onSend={onRejectRetry} isStreaming activeTurnId="turn-a" pendingQueueKey="chat-a" />);
    fireEvent.change(rejectFirst.container.querySelector<HTMLInputElement>('input[type="file"]')!, {
      target: { files: [new File(["image"], "queued.png", { type: "image/png" })] },
    });
    await screen.findByRole("img", { name: "queued.png" });
    for (const text of ["queued attachment", "more guidance"]) {
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: text } });
      fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
    }
    rejectFirst.unmount();
    const rejectReturned = render(<ThreadComposer onSend={onRejectRetry} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    await waitFor(() => expect(onRejectRetry).toHaveBeenCalledTimes(1));
    await act(async () => { rejectDelivery(new Error("Attachment upload interrupted")); });
    expect(screen.getAllByTestId("queued-prompt-item")[0]).toHaveTextContent("queued attachment");
    expect(screen.getAllByTestId("queued-prompt-item")[1]).toHaveTextContent("more guidance");
    expect(onRejectRetry).toHaveBeenCalledTimes(1);
    rejectReturned.unmount();
    render(<ThreadComposer onSend={onRejectRetry} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    expect(screen.getAllByTestId("queued-prompt-item")[0]).toHaveTextContent("queued attachment");
    expect(screen.getAllByTestId("queued-prompt-item")[1]).toHaveTextContent("more guidance");
    expect(onRejectRetry).toHaveBeenCalledTimes(1);
    onRejectRetry.mockReturnValue(true);
    fireEvent.click(within(screen.getAllByTestId("queued-prompt-item")[0]).getByRole("button", { name: "Send now" }));
    expect(onRejectRetry).toHaveBeenCalledTimes(2);
    expect(onRejectRetry.mock.calls[1][0]).toBe("queued attachment");
    expect(onRejectRetry.mock.calls[1][1]).toEqual([expect.objectContaining({ media: expect.objectContaining({ name: "queued.png" }) })]);
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("more guidance");

    resetComposerTest();
    window.localStorage.setItem("nanobot.webui.composerQueuedGuidance.v1:chat-a", JSON.stringify([{ id: "legacy-draft", text: "legacy follow-up" }]));
    const onLegacySend = vi.fn();
    render(<ThreadComposer onSend={onLegacySend} pendingQueueKey="chat-a" completedTurnIds={["old-turn"]} />);
    expect(screen.getByText("legacy follow-up")).toBeInTheDocument();
    expect(onLegacySend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onLegacySend).toHaveBeenCalledWith("legacy follow-up");

    resetComposerTest();
    const setItem = vi.spyOn(window.localStorage, "setItem");
    const tempView = render(<ThreadComposer onSend={vi.fn()} onStop={vi.fn()} isStreaming pendingQueueKey={null} placeholder="Type your message..." />);
    const tempInput = screen.getByLabelText("Message input");
    fireEvent.change(tempInput, { target: { value: "do not persist this" } });
    fireEvent.keyDown(tempInput, { key: "Enter" });
    expect(await screen.findByText("do not persist this")).toBeInTheDocument();
    expect(setItem).not.toHaveBeenCalled();
    tempView.unmount();
    render(<ThreadComposer onSend={vi.fn()} onStop={vi.fn()} isStreaming pendingQueueKey={null} placeholder="Type your message..." />);
    await waitFor(() => expect(screen.queryByText("do not persist this")).not.toBeInTheDocument());
    expect(setItem).not.toHaveBeenCalled();
  });
});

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

    fireEvent.change(input, { target: { value: "  /INSPECT now", selectionStart: 14 } });
    const overlay = container.querySelector<HTMLElement>(".composer-inline-overlay");
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).toBe("  /INSPECT now");
    expect(overlay).toHaveClass("composer-inline-overlay", "overflow-x-hidden", "overflow-y-auto");
    expect(screen.getByTestId("composer-slash-command")).toHaveTextContent("/INSPECT");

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

    fireEvent.change(input, { target: { value: "/inspect 5", selectionStart: 10 } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("/inspect 5", undefined, { sideChannel: true });
    expect(onQuotedContextChange).not.toHaveBeenCalledWith(null);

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

function mockVoiceAudioInput(
  sample = 128,
  state: AudioContextState = "running",
  decodedChannels?: Float32Array[],
) {
  const decodeAudioDataMock = vi.fn(async () => {
    if (!decodedChannels) throw new Error("decodeAudioData not mocked");
    return {
      numberOfChannels: decodedChannels.length,
      sampleRate: 16_000,
      getChannelData: (channel: number) => decodedChannels[channel],
    } as AudioBuffer;
  });

  class FakeAudioContext {
    state = state;

    createMediaStreamSource() {
      return { connect: vi.fn(), disconnect: vi.fn() };
    }

    createAnalyser() {
      return {
        fftSize: 256,
        smoothingTimeConstant: 0,
        disconnect: vi.fn(),
        getByteTimeDomainData: (data: Uint8Array) => data.fill(sample),
      };
    }

    close = vi.fn(async () => undefined);
    decodeAudioData = decodeAudioDataMock;
    resume = vi.fn(async () => undefined);
  }

  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
    window.setTimeout(() => callback(performance.now()), 16) as unknown as number
  );
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) =>
    window.clearTimeout(id as unknown as number)
  );
  return { decodeAudioData: decodeAudioDataMock };
}

function bytesFromDataUrl(dataUrl: string): Uint8Array {
  const [, base64 = ""] = dataUrl.split(",");
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.slice(offset, offset + length));
}

describe("ThreadComposer", () => {
  it("switches primary voice/send button with drafts and transcribes standard or MiMo WAV voice input", async () => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} onTranscribeAudio={vi.fn(async () => "voice")} />);
    const input = screen.getByRole("textbox");
    const action = screen.getByRole("button", { name: "Voice input" });
    expect(screen.queryByRole("button", { name: "Send message" })).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "Voice input" })).toBe(action);
    fireEvent.change(input, { target: { value: "send this" } });
    expect(screen.getByRole("button", { name: "Send message" })).toBe(action);
    expect(screen.queryByRole("button", { name: "Voice input" })).not.toBeInTheDocument();
    fireEvent.click(action);
    expect(onSend).toHaveBeenCalledWith("send this", undefined, undefined);
    expect(screen.getByRole("button", { name: "Voice input" })).toBe(action);

    resetComposerTest();
    mockBlobUrls();
    const attachView = render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "voice")} />);
    fireEvent.change(attachView.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "photo.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Voice input" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove attachment" }));
    expect(screen.getByRole("button", { name: "Voice input" })).toBeInTheDocument();

    resetComposerTest();
    mockVoiceRecorder();
    const onWebmSend = vi.fn();
    const onWebmTranscribe = vi.fn(async () => "hello voice");
    render(<ThreadComposer onSend={onWebmSend} onTranscribeAudio={onWebmTranscribe} placeholder="Type your message..." />);
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    advanceVoiceCapture();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(onWebmTranscribe).toHaveBeenCalledWith(
      expect.stringMatching(/^data:audio\/webm;base64,/),
      expect.objectContaining({ durationMs: expect.any(Number) }),
    ));
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("hello voice"));
    expect(onWebmSend).not.toHaveBeenCalled();

    resetComposerTest();
    mockVoiceRecorder(new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }));
    const { decodeAudioData } = mockVoiceAudioInput(180, "running", [new Float32Array([0, 0.5, -0.5])]);
    const onMimoTranscribe = vi.fn<NonNullable<React.ComponentProps<typeof ThreadComposer>["onTranscribeAudio"]>>(
      async () => "mimo voice",
    );
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={onMimoTranscribe} placeholder="Type your message..." transcriptionProvider="xiaomi_mimo" />);
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    advanceVoiceCapture();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(onMimoTranscribe).toHaveBeenCalledTimes(1));
    const [dataUrl, options] = onMimoTranscribe.mock.calls[0];
    expect(dataUrl).toMatch(/^data:audio\/wav;base64,/);
    expect(options).toEqual(expect.objectContaining({ durationMs: expect.any(Number) }));
    expect(decodeAudioData).toHaveBeenCalledTimes(1);
    const bytes = bytesFromDataUrl(dataUrl);
    const view = new DataView(bytes.buffer);
    expect(ascii(bytes, 0, 4)).toBe("RIFF");
    expect(ascii(bytes, 8, 4)).toBe("WAVE");
    expect(ascii(bytes, 12, 4)).toBe("fmt ");
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(ascii(bytes, 36, 4)).toBe("data");
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("mimo voice"));
  });

  it("handles voice capability errors, microphone retries, too-short captures, and duplicate-start guards", async () => {
    const insecure = mockVoiceRecorder();
    vi.stubGlobal("isSecureContext", false);
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "unused")} placeholder="Type your message..." />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByText(
      "Chrome and other browsers block microphone access on remote HTTP pages for security. Open this WebUI over HTTPS to use voice input.",
    )).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "Continue by typing" } });
    expect(screen.getByRole("alert").closest("[data-toast-tone=error]")).not.toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Open this WebUI over HTTPS");
    expect(insecure.getUserMedia).not.toHaveBeenCalled();

    resetComposerTest();
    const unsupported = mockVoiceRecorder();
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("MediaRecorder", undefined);
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "unused")} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByText("Voice input is not supported in this browser.")).toBeInTheDocument();
    expect(unsupported.getUserMedia).not.toHaveBeenCalled();

    resetComposerTest();
    const notFound = mockVoiceRecorder();
    notFound.getUserMedia.mockRejectedValue(new DOMException("No microphone", "NotFoundError"));
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "unused")} />, { wrapper: ToastProvider });
    const retry = screen.getByRole("button", { name: "Voice input" });
    fireEvent.click(retry);
    const firstToast = await screen.findByRole("alert");
    expect(firstToast.closest("[data-toast-tone=error]")).not.toBeNull();
    expect(firstToast).toHaveTextContent("Connect a microphone to record.");
    fireEvent.click(retry);
    await waitFor(() => expect(firstToast).not.toBeInTheDocument());
    expect(notFound.getUserMedia).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert")).toHaveTextContent("Connect a microphone to record.");

    resetComposerTest();
    const perm = mockVoiceRecorder();
    perm.getUserMedia.mockRejectedValueOnce(new Error("permission denied"));
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "voice retry")} placeholder="Type your message..." />, { wrapper: ToastProvider });
    const permBtn = screen.getByRole("button", { name: "Voice input" });
    fireEvent.click(permBtn);
    const permission = await screen.findByRole("alert");
    expect(permission).toHaveTextContent("Allow microphone access in the address bar, then retry.");
    expect(permission.closest("[data-toast-tone=error]")).not.toBeNull();
    fireEvent.click(permBtn);
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));

    resetComposerTest();
    mockVoiceRecorder();
    const shortTranscribe = vi.fn(async () => "should not appear");
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={shortTranscribe} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(screen.getByText("Hold a little longer to record voice.")).toBeInTheDocument());
    expect(shortTranscribe).not.toHaveBeenCalled();

    resetComposerTest();
    const pending = mockVoiceRecorder();
    let resolveStream: ((stream: Awaited<ReturnType<typeof pending.getUserMedia>>) => void) | undefined;
    pending.getUserMedia.mockImplementation(() => new Promise((resolve) => { resolveStream = resolve; }));
    const onPendingTranscribe = vi.fn(async () => "one recording");
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={onPendingTranscribe} placeholder="Type your message..." />);
    const dupBtn = screen.getByRole("button", { name: "Voice input" });
    fireEvent.click(dupBtn);
    fireEvent.click(dupBtn);
    expect(pending.getUserMedia).toHaveBeenCalledTimes(1);
    await act(async () => { resolveStream?.({ getTracks: () => [{ stop: pending.stopTrack }] }); });
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    advanceVoiceCapture();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(onPendingTranscribe).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("one recording"));
  });

  it("supports press-and-hold touch recording and ignores delayed synthetic clicks", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { getUserMedia } = mockVoiceRecorder();
      const onSend = vi.fn();
      const onTranscribeAudio = vi.fn(async () => "held once");
      render(<ThreadComposer onSend={onSend} onTranscribeAudio={onTranscribeAudio} placeholder="Type your message..." />);
      const voiceButton = screen.getByRole("button", { name: "Voice input" });
      fireEvent.pointerDown(voiceButton, { button: 0, pointerId: 1, pointerType: "touch" });
      await act(async () => { await vi.advanceTimersByTimeAsync(180); });
      expect(screen.getByLabelText("Recording 0:00")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      fireEvent.pointerUp(screen.getByRole("button", { name: "Stop recording" }), { pointerId: 1, pointerType: "touch" });
      vi.useRealTimers();
      await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("held once"));
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend).not.toHaveBeenCalled();
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      expect(onTranscribeAudio).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["pointerUp", "pointerCancel"] as const)("stops a held recording on %s after going offline", async (release) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { stopTrack } = mockVoiceRecorder();
    const props = { onSend: vi.fn(), onTranscribeAudio: vi.fn(async () => "unused") };
    const { rerender } = render(<ThreadComposer {...props} />, { wrapper: ToastProvider });
    const voiceButton = screen.getByRole("button", { name: "Voice input" });
    const touch = { button: 0, pointerId: 1, pointerType: "touch" };
    fireEvent.pointerDown(voiceButton, touch);
    await act(async () => { await vi.advanceTimersByTimeAsync(180); });
    expect(screen.getByLabelText("Recording 0:00")).toBeInTheDocument();

    rerender(<ThreadComposer {...props} connectionOffline />);
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(stopTrack).not.toHaveBeenCalled();
    fireEvent[release](voiceButton, touch);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText(/Recording /)).not.toBeInTheDocument();
    vi.useRealTimers();
    expect(await screen.findByRole("button", { name: "Voice input" })).toBeDisabled();
    expect(props.onTranscribeAudio).not.toHaveBeenCalled();
  });

  it("supports keyboard-hold voice recording and preserves draft text on transcription failure", async () => {
    mockVoiceRecorder();
    const onShortcutSend = vi.fn();
    const onShortcutTranscribe = vi.fn(async () => "shortcut voice");
    render(<ThreadComposer onSend={onShortcutSend} onTranscribeAudio={onShortcutTranscribe} placeholder="Type your message..." />);
    const voiceButton = screen.getByRole("button", { name: "Voice input" });
    expect(voiceButton).not.toHaveAttribute("title");
    expect(voiceButton).toHaveAttribute("aria-keyshortcuts", "Control+Shift+D");
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    advanceVoiceCapture();
    fireEvent.keyUp(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    await waitFor(() => expect(onShortcutTranscribe).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("shortcut voice"));
    expect(onShortcutSend).not.toHaveBeenCalled();

    resetComposerTest();
    mockVoiceRecorder();
    const onFailSend = vi.fn();
    const onFailTranscribe = vi.fn(async () => { throw new Error("not_configured"); });
    render(<ThreadComposer onSend={onFailSend} onTranscribeAudio={onFailTranscribe} placeholder="Type your message..." />, { wrapper: ToastProvider });
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.keyDown(window, { key: "D", code: "KeyD", ctrlKey: true, shiftKey: true });
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    advanceVoiceCapture();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(screen.getByText("Configure a transcription provider first.")).toBeInTheDocument());
    expect(input).toHaveValue("draft");
    expect(onFailSend).not.toHaveBeenCalled();
  });

  it("transcribes audio even when waveform samples are silent or AudioContext is suspended", async () => {
    for (const [state, text] of [["running", "quiet voice"], ["suspended", "voice text"]] as const) {
      resetComposerTest();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        mockVoiceRecorder();
        mockVoiceAudioInput(128, state);
        const onTranscribeAudio = vi.fn(async () => text);
        render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={onTranscribeAudio} placeholder="Type your message..." />);
        fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(screen.getByLabelText("Recording 0:00")).toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(1_150); });
        expect(screen.queryByText("No microphone input detected."), state).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));
        vi.useRealTimers();
        await waitFor(() => expect(onTranscribeAudio, state).toHaveBeenCalledTimes(1));
        expect(screen.getByDisplayValue(text), state).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    }
  });
});

describe("session composer drafts", () => {
  it("cancels active or transcribing voice input via button/Escape, disables Mic offline, and cleans up pending getUserMedia on unmount", async () => {
    const { stopTrack } = mockVoiceRecorder();
    const onTranscribe = vi.fn(async () => "should not arrive");
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={onTranscribe} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Recording 0:00")).not.toBeInTheDocument();
    expect(stopTrack).toHaveBeenCalled();
    expect(onTranscribe).not.toHaveBeenCalled();

    resetComposerTest();
    mockVoiceRecorder();
    let finishTranscribe!: (text: string) => void;
    const onSlowTranscribe = vi.fn(() => new Promise<string>((resolve) => { finishTranscribe = resolve; }));
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={onSlowTranscribe} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    advanceVoiceCapture();
    fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));
    expect(await screen.findByRole("button", { name: "Transcribing" })).toBeDisabled();
    await waitFor(() => expect(onSlowTranscribe).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Voice input" })).toBeEnabled());
    await act(async () => { finishTranscribe("late transcript"); });
    expect(screen.getByLabelText("Message input")).toHaveValue("");

    resetComposerTest();
    const { getUserMedia } = mockVoiceRecorder();
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "offline")} connectionOffline />, { wrapper: ToastProvider });
    expect(screen.getByRole("button", { name: "Voice input" })).toBeDisabled();
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    expect(getUserMedia).not.toHaveBeenCalled();

    resetComposerTest();
    mockVoiceRecorder();
    const pendingStop = vi.fn();
    let resolveMedia!: (stream: MediaStream) => void;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(() => new Promise<MediaStream>((resolve) => { resolveMedia = resolve; })),
      },
    });
    const pendingView = render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "late")} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    pendingView.unmount();
    await act(async () => {
      resolveMedia({ getTracks: () => [{ stop: pendingStop }] } as unknown as MediaStream);
    });
    expect(pendingStop).toHaveBeenCalledTimes(1);
  });

  it("gates Ctrl+Shift+D behind open dialogs, hidden split panes, and active-pane vs subagent composer ownership", async () => {
    const { getUserMedia } = mockVoiceRecorder();
    const onMainTranscribe = vi.fn(async () => "main");
    const onHiddenTranscribe = vi.fn(async () => "hidden");
    const onSubagentTranscribe = vi.fn(async () => "subagent");
    render(
      <div>
        <div role="dialog" aria-label="Open modal">Modal content</div>
        <div data-active-composer="true">
          <ThreadComposer onSend={vi.fn()} onTranscribeAudio={onMainTranscribe} inputAriaLabel="Main input" />
        </div>
        <div hidden aria-hidden="true">
          <ThreadComposer onSend={vi.fn()} onTranscribeAudio={onHiddenTranscribe} inputAriaLabel="Hidden input" />
        </div>
        <ThreadComposer onSend={vi.fn()} onTranscribeAudio={onSubagentTranscribe} inputAriaLabel="Subagent input" autoFocus={false} />
      </div>,
    );
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    expect(getUserMedia).not.toHaveBeenCalled();

    screen.getByRole("dialog", { name: "Open modal" }).remove();
    (document.activeElement as HTMLElement | null)?.blur?.();
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    expect(await screen.findAllByLabelText("Recording 0:00")).toHaveLength(1);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByLabelText("Recording 0:00")).not.toBeInTheDocument());

    const subagentInput = screen.getByLabelText("Subagent input");
    subagentInput.focus();
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    expect(await screen.findAllByLabelText("Recording 0:00")).toHaveLength(1);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByLabelText("Recording 0:00")).not.toBeInTheDocument());
  });
});
