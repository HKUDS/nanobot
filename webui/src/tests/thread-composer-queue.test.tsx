import { act, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  COMMANDS,
  mockBlobUrls,
  resetComposerTest,
  mockVoiceRecorder,
  waitForVoiceCapture,
  stubCoarsePointer,
} from "./thread-composer-fixtures";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { encodeImage } from "@/lib/imageEncode";

afterEach(resetComposerTest);

describe("ThreadComposer", () => {
  it("manages streaming stop/send switching, coarse interjection, waiting guidance merging, and encoding stop", () => {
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
    expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSwitchStop).not.toHaveBeenCalled();
    expect(onSwitchSend).toHaveBeenCalledWith("one more thing:", undefined, { continueActiveTurn: true });

    resetComposerTest();
    stubCoarsePointer();
    const onCoarseSend = vi.fn();
    render(<ThreadComposer onSend={onCoarseSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const coarseInput = screen.getByLabelText("Message input");
    fireEvent.change(coarseInput, { target: { value: "hold on, actually…" } });
    const keyEvent = createEvent.keyDown(coarseInput, { key: "Enter" });
    fireEvent(coarseInput, keyEvent);
    expect(keyEvent.defaultPrevented).toBe(false);
    expect(onCoarseSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onCoarseSend).toHaveBeenCalledWith("hold on, actually…", undefined, { continueActiveTurn: true });

    resetComposerTest();
    const onMergeSend = vi.fn();
    render(<ThreadComposer onSend={onMergeSend} onStop={vi.fn()} isStreaming />);
    const mergeInput = screen.getByLabelText("Message input");
    fireEvent.change(mergeInput, { target: { value: "waiting guidance" } });
    fireEvent.keyDown(mergeInput, { key: "Enter" });
    fireEvent.change(mergeInput, { target: { value: "send this now" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onMergeSend).toHaveBeenCalledWith("waiting guidance\nsend this now", undefined, { continueActiveTurn: true });
    expect(onMergeSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();

    resetComposerTest();
    const onSideChannel = vi.fn();
    render(<ThreadComposer onSend={onSideChannel} onStop={vi.fn()} isStreaming slashCommands={COMMANDS} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/inspect 5" } });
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
    expect(screen.queryByText("Send now, or wait for the current response to finish.")).not.toBeInTheDocument();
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

  it("handles queued guidance Enter interjection, voice recording guard, stop pause, modifiers, IME, and consecutive merges", async () => {
    const onRepeatSend = vi.fn();
    render(<ThreadComposer onSend={onRepeatSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const repeatInput = screen.getByLabelText("Message input");
    fireEvent.change(repeatInput, { target: { value: "send this guidance now" } });
    fireEvent.keyDown(repeatInput, { key: "Enter" });
    expect(onRepeatSend).not.toHaveBeenCalled();
    expect(repeatInput).toHaveValue("");
    expect(screen.getByText("send this guidance now")).toBeInTheDocument();
    fireEvent.keyDown(repeatInput, { key: "Enter", repeat: true });
    expect(onRepeatSend).not.toHaveBeenCalled();
    fireEvent.keyDown(repeatInput, { key: "Enter" });
    expect(onRepeatSend).toHaveBeenCalledWith("send this guidance now", undefined, { continueActiveTurn: true });
    expect(onRepeatSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("send this guidance now")).not.toBeInTheDocument();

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
    await waitForVoiceCapture();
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
      expect(onSend, interaction).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Enter" });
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
      expect(onSend, modifier).not.toHaveBeenCalled();
      expect(screen.getByRole("group", { name: "Waiting to send" }), modifier).toHaveTextContent("waiting guidance");
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend, modifier).toHaveBeenCalledTimes(1);
      expect(onSend, modifier).toHaveBeenCalledWith("waiting guidance", undefined, { continueActiveTurn: true });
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
    expect(onImeSend).toHaveBeenCalledTimes(1);
    expect(onImeSend).toHaveBeenCalledWith("waiting guidance", undefined, { continueActiveTurn: true });

    resetComposerTest();
    const onDoubleSend = vi.fn();
    render(<ThreadComposer onSend={onDoubleSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const doubleInput = screen.getByLabelText("Message input");
    fireEvent.change(doubleInput, { target: { value: "older guidance" } });
    fireEvent.keyDown(doubleInput, { key: "Enter" });
    fireEvent.change(doubleInput, { target: { value: "guide this one now" } });
    fireEvent.keyDown(doubleInput, { key: "Enter" });
    fireEvent.keyDown(doubleInput, { key: "Enter" });
    expect(onDoubleSend).toHaveBeenCalledWith("older guidance\nguide this one now", undefined, { continueActiveTurn: true });
    expect(onDoubleSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();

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
    expect(within(queue).getByText("first follow-up second follow-up")).toHaveTextContent("first follow-up second follow-up");
    expect(within(queue).getAllByRole("button", { name: "Edit message" })).toHaveLength(1);
    expect(within(queue).getAllByRole("button", { name: "Send now" })).toHaveLength(1);
    flushView.rerender(<ThreadComposer onSend={onFlushSend} onStop={vi.fn()} isStreaming={false} placeholder="Type your message..." />);
    await waitFor(() => expect(onFlushSend).toHaveBeenCalledWith("first follow-up\nsecond follow-up"));
    expect(onFlushSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    flushView.rerender(<ThreadComposer onSend={onFlushSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    flushView.rerender(<ThreadComposer onSend={onFlushSend} onStop={vi.fn()} isStreaming={false} placeholder="Type your message..." />);
    expect(onFlushSend).toHaveBeenCalledTimes(1);
  });

  it("edits queued guidance with focus/caret restoration, preserves newer drafts, queues images, and deletes across remounts", async () => {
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
    const onCompleteSend = vi.fn();
    const completeView = render(<ThreadComposer onSend={onCompleteSend} isStreaming />);
    const completeInput = screen.getByLabelText("Message input");
    for (const text of ["first follow-up", "second follow-up"]) {
      fireEvent.change(completeInput, { target: { value: text } });
      fireEvent.keyDown(completeInput, { key: "Enter" });
    }
    fireEvent.change(completeInput, { target: { value: "third follow-up" } });
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    expect(completeInput).toHaveValue("first follow-up\nsecond follow-up\nthird follow-up");
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    fireEvent.change(completeInput, { target: { value: "edited complete message" } });
    fireEvent.keyDown(completeInput, { key: "Enter" });
    completeView.rerender(<ThreadComposer onSend={onCompleteSend} />);
    expect(onCompleteSend).toHaveBeenCalledTimes(1);
    expect(onCompleteSend).toHaveBeenCalledWith("edited complete message");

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
    fireEvent.click(screen.getByRole("button", { name: "Delete message" }));
    first.unmount();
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
    fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
    expect(onPersistSend).toHaveBeenCalledTimes(1);
    expect(onPersistSend).toHaveBeenCalledWith("remember this edited follow-up", undefined, { continueActiveTurn: true });
    remount.unmount();
    render(<ThreadComposer onSend={onPersistSend} onStop={vi.fn()} isStreaming pendingQueueKey="chat-a" placeholder="Type your message..." />);
    await waitFor(() => expect(screen.queryByText("remember this edited follow-up")).not.toBeInTheDocument());

    resetComposerTest();
    let acceptDelivery!: (accepted: boolean) => void;
    const delivery = new Promise<boolean>((resolve) => { acceptDelivery = resolve; });
    const onTurnSend = vi.fn().mockReturnValueOnce(delivery);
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
    expect(screen.getByText("first follow-up second follow-up")).toBeInTheDocument();
    expect(onTurnSend).not.toHaveBeenCalled();
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-other"]} />);
    expect(onTurnSend).not.toHaveBeenCalled();
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    await waitFor(() => expect(onTurnSend).toHaveBeenCalledWith("first follow-up\nsecond follow-up"));
    for (let update = 0; update < 3; update += 1) {
      returned.rerender(<ThreadComposer onSend={(...args) => onTurnSend(...args)} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    }
    expect(onTurnSend).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Send now" })).toBeDisabled();
    await act(async () => { acceptDelivery(true); await delivery; });
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" isStreaming activeTurnId="turn-next" completedTurnIds={["turn-a"]} />);
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    expect(onTurnSend).toHaveBeenCalledTimes(1);
    returned.unmount();
    render(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a", "turn-next"]} />);
    expect(onTurnSend).toHaveBeenCalledTimes(1);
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
    expect(screen.getByText("queued attachment more guidance")).toBeInTheDocument();
    expect(onRejectRetry).toHaveBeenCalledTimes(1);
    rejectReturned.unmount();
    render(<ThreadComposer onSend={onRejectRetry} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    expect(screen.getByText("queued attachment more guidance")).toBeInTheDocument();
    expect(onRejectRetry).toHaveBeenCalledTimes(1);
    onRejectRetry.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onRejectRetry).toHaveBeenCalledTimes(2);
    expect(onRejectRetry.mock.calls[1][0]).toBe("queued attachment\nmore guidance");
    expect(onRejectRetry.mock.calls[1][1]).toEqual([expect.objectContaining({ media: expect.objectContaining({ name: "queued.png" }) })]);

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
