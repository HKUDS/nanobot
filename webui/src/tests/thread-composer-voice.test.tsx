import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { mockBlobUrls, resetComposerTest, mockVoiceRecorder, waitForVoiceCapture } from "./thread-composer-fixtures";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ToastProvider } from "@/components/ui/toast";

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

afterEach(resetComposerTest);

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
    await waitForVoiceCapture();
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
    await waitForVoiceCapture();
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
    await waitForVoiceCapture();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(onPendingTranscribe).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("one recording"));
  });

  it("supports press-and-hold touch recording and ignores delayed synthetic clicks", async () => {
    const { getUserMedia } = mockVoiceRecorder();
    const onSend = vi.fn();
    const onTranscribeAudio = vi.fn(async () => "held once");
    render(<ThreadComposer onSend={onSend} onTranscribeAudio={onTranscribeAudio} placeholder="Type your message..." />);
    const voiceButton = screen.getByRole("button", { name: "Voice input" });
    fireEvent.pointerDown(voiceButton, { button: 0, pointerId: 1, pointerType: "touch" });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 180)); });
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    await waitForVoiceCapture();
    fireEvent.pointerUp(screen.getByRole("button", { name: "Stop recording" }), { pointerId: 1, pointerType: "touch" });
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("held once"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(onTranscribeAudio).toHaveBeenCalledTimes(1);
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
    await waitForVoiceCapture();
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
    await waitForVoiceCapture();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(screen.getByText("Configure a transcription provider first.")).toBeInTheDocument());
    expect(input).toHaveValue("draft");
    expect(onFailSend).not.toHaveBeenCalled();
  });

  it("transcribes audio even when waveform samples are silent or AudioContext is suspended", async () => {
    for (const [state, text] of [["running", "quiet voice"], ["suspended", "voice text"]] as const) {
      resetComposerTest();
      mockVoiceRecorder();
      mockVoiceAudioInput(128, state);
      const onTranscribeAudio = vi.fn(async () => text);
      render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={onTranscribeAudio} placeholder="Type your message..." />);
      fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
      expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_150)); });
      expect(screen.queryByText("No microphone input detected."), state).not.toBeInTheDocument();
      fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
      await waitFor(() => expect(onTranscribeAudio, state).toHaveBeenCalledTimes(1));
      expect(screen.getByDisplayValue(text), state).toBeInTheDocument();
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
    await waitForVoiceCapture();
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

    // Removing the open dialog lets only the active-pane composer start recording when neither input is focused.
    screen.getByRole("dialog", { name: "Open modal" }).remove();
    (document.activeElement as HTMLElement | null)?.blur?.();
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    expect(await screen.findAllByLabelText("Recording 0:00")).toHaveLength(1);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByLabelText("Recording 0:00")).not.toBeInTheDocument());

    // Focusing the subagent composer redirects Ctrl+Shift+D to that composer only.
    const subagentInput = screen.getByLabelText("Subagent input");
    subagentInput.focus();
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    expect(await screen.findAllByLabelText("Recording 0:00")).toHaveLength(1);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByLabelText("Recording 0:00")).not.toBeInTheDocument());
  });
});
