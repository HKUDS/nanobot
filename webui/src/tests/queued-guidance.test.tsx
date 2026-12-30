import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/ui/toast";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import type { CliAppInfo, McpPresetInfo, SessionMention, SlashCommand, WebUIIngressLimits } from "@/lib/types";
import { ComposerDraftStore } from "@/lib/composer-draft";
import { formatQuotedUserMessage } from "@/lib/user-message-quote";

vi.mock("@/lib/imageEncode", () => ({
  encodeImage: vi.fn(async () => ({
    ok: true,
    dataUrl: "data:image/png;base64,aW1hZ2U=",
    bytes: 5,
    normalized: false,
  })),
}));

const STORAGE_KEY = "nanobot.webui.composerQueuedGuidance.v1:chat-a";
const PNG = { dataUrl: "data:image/png;base64,aW1hZ2U=", kind: "image", name: "first.png" };
const DOCUMENT = { dataUrl: "data:text/plain;base64,aGVsbG8=", kind: "file", name: "second.txt" };

function limits(attachments: Partial<WebUIIngressLimits["attachments"]> = {}, maxTextBytes = 65536): WebUIIngressLimits {
  return {
    transport: { max_frame_bytes: 1024 * 1024, envelope_reserve_bytes: 1024 },
    message: { max_text_bytes: maxTextBytes },
    attachments: { max_count: 4, max_file_bytes: 6 * 1024 * 1024, max_total_bytes: 24 * 1024 * 1024, ...attachments },
  };
}

function enter(text: string): void {
  const input = screen.getByLabelText("Message input");
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter" });
}

function mention(name: string): SessionMention {
  return { name, session_key: `websocket:${name}`, title: name };
}

function resetScenario(): void {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
}

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("discrete waiting messages", () => {
  it("preserves per-item file references, restores discrete legacy entries, and preserves long queued text across remounts", async () => {
    const onSend = vi.fn();
    const props = { onSend, isStreaming: true, pendingQueueKey: "chat-a", onInspectAttachment: async (path: string) => ({
      path, name: "report.csv", kind: "file" as const, size: 12, mime: "text/csv", url: "",
    }) };
    const view = render(<ThreadComposer {...props} />);
    const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    for (const [prefix, path] of [["Keep ", "./a/report.csv"], ["Change ", "./b/report.csv"]]) {
      fireEvent.change(input, { target: { value: prefix } });
      input.setSelectionRange(prefix.length, prefix.length);
      await act(async () => { fireEvent.paste(input, { clipboardData: { items: [], getData: () => path } }); });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    view.unmount();
    render(<ThreadComposer {...props} />);
    const refItems = screen.getAllByTestId("queued-prompt-item");
    expect(refItems).toHaveLength(2);
    fireEvent.click(within(refItems[0]).getByRole("button", { name: "Send now" }));
    expect(onSend.mock.calls[0][0]).toBe("Keep [File #1: report.csv]");
    expect(onSend.mock.calls[0][1].map((a: { media: { path: string } }) => a.media.path)).toEqual(["./a/report.csv"]);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onSend.mock.calls[1][0]).toBe("Change [File #1: report.csv]");
    expect(onSend.mock.calls[1][1].map((a: { media: { path: string } }) => a.media.path)).toEqual(["./b/report.csv"]);

    resetScenario();

    const alpha = mention("alpha");
    const beta = mention("beta");
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { id: "first", text: "1 @alpha", images: [PNG], quotedContext: "first quote", sessionMentions: [alpha] },
      { id: "second", text: "2 @alpha @beta", images: [DOCUMENT], quotedContext: "second quote", sessionMentions: [alpha, beta] },
    ]));
    const onLegacySend = vi.fn();
    render(<ThreadComposer onSend={onLegacySend} pendingQueueKey="chat-a" isStreaming />);
    const pending = screen.getByRole("group", { name: "Waiting to send" });
    expect(within(pending).getAllByRole("button", { name: "Send now" })).toHaveLength(2);
    const legacyItems = within(pending).getAllByTestId("queued-prompt-item");
    expect(legacyItems[0]).toHaveTextContent("first.png");
    expect(legacyItems[1]).toHaveTextContent("second.txt");
    fireEvent.click(within(legacyItems[0]).getByRole("button", { name: "Send now" }));
    expect(onLegacySend).toHaveBeenCalledTimes(1);
    expect(onLegacySend).toHaveBeenCalledWith("1 @alpha", [
      expect.objectContaining({ media: { data_url: PNG.dataUrl, name: PNG.name }, preview: expect.objectContaining({ kind: "image" }) }),
    ], {
      continueActiveTurn: true,
      quotedContext: "first quote",
      sessionMentions: [alpha],
    });
    fireEvent.click(within(pending).getByRole("button", { name: "Send now" }));
    expect(onLegacySend).toHaveBeenCalledTimes(2);
    expect(onLegacySend).toHaveBeenLastCalledWith("2 @alpha @beta", [
      expect.objectContaining({ media: { data_url: DOCUMENT.dataUrl, name: DOCUMENT.name }, preview: expect.objectContaining({ kind: "file" }) }),
    ], {
      continueActiveTurn: true,
      quotedContext: "second quote",
      sessionMentions: [alpha, beta],
    });

    resetScenario();

    const onLongSend = vi.fn();
    const first = render(<ThreadComposer onSend={onLongSend} pendingQueueKey="chat-a" isStreaming />);
    const texts = ["a".repeat(3000), "b".repeat(3000)];
    texts.forEach(enter);
    first.unmount();
    render(<ThreadComposer onSend={onLongSend} pendingQueueKey="chat-a" isStreaming />);
    const longItems = screen.getAllByTestId("queued-prompt-item");
    expect(longItems).toHaveLength(2);
    fireEvent.click(within(longItems[0]).getByRole("button", { name: "Send now" }));
    expect(onLongSend).toHaveBeenCalledWith(texts[0], undefined, { continueActiveTurn: true });
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onLongSend).toHaveBeenLastCalledWith(texts[1], undefined, { continueActiveTurn: true });
  });

  it("enforces per-message ingress limits for local attachments, UTF-8 text, formatted quotes, and attachment caps", async () => {
    for (const kind of ["video", "file"] as const) {
      const local = {
        path: `C:\\project\\large.${kind === "video" ? "mp4" : "pdf"}`,
        name: "large reference",
        kind,
        size: 64 * 1024 * 1024 + 1,
        mime: kind === "video" ? "video/mp4" : "application/pdf",
        url: "/api/media/sig/local",
      };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
        { id: "first", text: "read references", images: [{ local, kind }, DOCUMENT] },
      ]));
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" ingressLimits={limits({ max_file_bytes: 5, max_total_bytes: 5 })} />);
      fireEvent.click(screen.getByRole("button", { name: "Send now" }));
      expect(onSend, `local ${kind}`).toHaveBeenCalledWith("read references", [
        expect.objectContaining({ media: { path: local.path, name: local.name } }),
        expect.objectContaining({ media: { data_url: DOCUMENT.dataUrl, name: DOCUMENT.name } }),
      ]);
      resetScenario();
    }

    const onUtf8Send = vi.fn();
    render(<ThreadComposer onSend={onUtf8Send} isStreaming ingressLimits={limits({}, 6)} />, { wrapper: ToastProvider });
    enter("一");
    enter("一二三");
    expect(screen.getByLabelText("Message input")).toHaveValue("一二三");
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("一");
    expect(screen.getByText(/Message text is too large/)).toBeInTheDocument();
    expect(onUtf8Send).not.toHaveBeenCalled();

    resetScenario();

    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { id: "first", text: "1", quotedContext: "first quote" },
    ]));
    const bytes = new TextEncoder().encode(formatQuotedUserMessage("2", "second quote")).length;
    const onQuoteSend = vi.fn();
    render(<ThreadComposer onSend={onQuoteSend} pendingQueueKey="chat-a" isStreaming quotedContext="second quote" ingressLimits={limits({}, bytes - 1)} />, { wrapper: ToastProvider });
    enter("2");
    expect(screen.getByLabelText("Message input")).toHaveValue("2");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)[0]).toMatchObject({ text: "1", quotedContext: "first quote" });
    expect(screen.getByText(/Message text is too large/)).toBeInTheDocument();
    expect(onQuoteSend).not.toHaveBeenCalled();

    resetScenario();

    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:queued-test") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    const onSeparateSend = vi.fn();
    const view = render(<ThreadComposer onSend={onSeparateSend} isStreaming ingressLimits={limits({ max_count: 1, max_total_bytes: 9 })} />, { wrapper: ToastProvider });
    const picker = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    for (const [index, name] of ["first.png", "second.png"].entries()) {
      fireEvent.change(picker, { target: { files: [new File(["image"], name, { type: "image/png" })] } });
      await screen.findByRole("img", { name });
      await waitFor(() => expect(screen.queryByLabelText("Encoding")).not.toBeInTheDocument());
      enter(String(index + 1));
    }
    expect(screen.getAllByTestId("queued-prompt-item")).toHaveLength(2);
    expect(screen.getAllByTestId("queued-prompt-item")[0]).toHaveTextContent("first.png");
    expect(screen.getAllByTestId("queued-prompt-item")[1]).toHaveTextContent("second.png");
    expect(onSeparateSend).not.toHaveBeenCalled();
  });

  it("preserves attachments across editing oversized items, draft round trips, and inline edits with active quotes", async () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { id: "first", text: "oversized", images: [PNG, DOCUMENT] },
    ]));
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" ingressLimits={limits({ max_count: 1 })} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Max 1 attachments per message");
    fireEvent.click(within(screen.getByRole("group", { name: "Waiting to send" })).getByRole("button", { name: "Edit message" }));
    expect(screen.getByLabelText("Message input")).toHaveValue("oversized");
    expect(screen.getAllByTestId("composer-chip")).toHaveLength(2);
    fireEvent.click(within(screen.getAllByTestId("composer-chip")[0]).getByRole("button", { name: "Remove attachment" }));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("oversized", [expect.objectContaining({ media: expect.objectContaining({ name: "second.txt" }) })], undefined);

    resetScenario();

    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { id: "first", text: "oversized", images: [PNG, DOCUMENT] },
    ]));
    const draftStore = new ComposerDraftStore();
    const roundTripProps = { onSend: vi.fn(), pendingQueueKey: "chat-a", draftKey: "chat-a", draftStore, ingressLimits: limits({ max_count: 1 }) };
    const roundTripView = render(<ThreadComposer {...roundTripProps} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    roundTripView.unmount();
    render(<ThreadComposer {...roundTripProps} />);
    await waitFor(() => expect(screen.queryByLabelText("Encoding…")).not.toBeInTheDocument());
    expect(screen.getAllByTestId("composer-chip")).toHaveLength(2);
    expect(draftStore.get("chat-a")?.attachments.map(item => "file" in item ? item.file.name : item.name)).toEqual(["first.png", "second.txt"]);

    resetScenario();

    const onQuotedContextChange = vi.fn();
    const quoteProps = { onSend: vi.fn(), isStreaming: true, onQuotedContextChange };
    const firstQuote = { text: "first", source: { unit: "a", start: 0, end: 5 } };
    const nextQuote = { text: "second", source: { unit: "b", start: 0, end: 6 } };
    const quoteView = render(<ThreadComposer {...quoteProps} quotedContext={[firstQuote]} />);
    enter("1");
    onQuotedContextChange.mockClear();
    quoteView.rerender(<ThreadComposer {...quoteProps} quotedContext={[nextQuote]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    expect(onQuotedContextChange).not.toHaveBeenCalled();
    const inlineEditor = within(screen.getByRole("group", { name: "Waiting to send" })).getByRole("textbox", { name: "Edit message" });
    expect(inlineEditor).toHaveValue("1");
    fireEvent.change(inlineEditor, { target: { value: "1 updated" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("1 updated");
    expect(within(screen.getByRole("group", { name: "Waiting to send" })).getByTestId("queued-prompt-quote")).toHaveTextContent("first");
    const quotes = screen.getAllByLabelText("Quoted context");
    expect(quotes).toHaveLength(2);
    expect(quotes[1]).toHaveTextContent("second");
  });

  it("preserves session targets per discrete queued item and across editing a persisted nine-target draft", () => {
    const mentions = Array.from({ length: 8 }, (_, index) => mention(`target${index}`));
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { id: "first", text: mentions.map((item) => `@${item.name}`).join(" "), sessionMentions: mentions },
    ]));
    const onAppendSend = vi.fn();
    render(<ThreadComposer onSend={onAppendSend} pendingQueueKey="chat-a" isStreaming sessions={[{
      key: "websocket:target8", channel: "websocket", chatId: "target8", title: "Ninth chat", preview: "",
      createdAt: null, updatedAt: null, handle: { id: `handle_${"a".repeat(32)}`, name: "target8" },
    }]} />, { wrapper: ToastProvider });
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "@target8" } });
    fireEvent.click(screen.getByRole("option", { name: /target8/i }));
    fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
    const mentionItems = screen.getAllByTestId("queued-prompt-item");
    expect(mentionItems).toHaveLength(2);
    fireEvent.click(within(mentionItems[0]).getByRole("button", { name: "Send now" }));
    expect(onAppendSend.mock.calls[0]?.[2].sessionMentions).toEqual(mentions);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onAppendSend.mock.calls[1]?.[2].sessionMentions).toEqual([
      expect.objectContaining({ session_key: "websocket:target8" }),
    ]);

    resetScenario();

    const targets = Array.from({ length: 9 }, (_, index) => mention(`target${index}`));
    const text = targets.map((item) => `@${item.name}`).join(" ");
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { id: "first", text, sessionMentions: targets },
    ]));
    const onEditSend = vi.fn();
    const editProps = { onSend: onEditSend, pendingQueueKey: "chat-a", draftKey: "chat-a", persistDraft: true };
    const view = render(<ThreadComposer {...editProps} draftStore={new ComposerDraftStore()} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    view.unmount();
    const refreshed = new ComposerDraftStore();
    expect(refreshed.get("chat-a", true)?.sessionMentions).toEqual(targets);
    render(<ThreadComposer {...editProps} draftStore={refreshed} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onEditSend.mock.calls[0]?.[2].sessionMentions).toEqual(targets);
  });

  it("handles in-flight send acceptance, upload rejection, /stop pause, manual retry, and paused head ordering", async () => {
    let rejectUpload!: (reason: Error) => void;
    const onRejectSend = vi.fn(() => new Promise<boolean>((_, no) => { rejectUpload = no; }));
    const uploadProps = { onSend: onRejectSend, pendingQueueKey: "chat-a", isStreaming: true };
    const uploadView = render(<ThreadComposer {...uploadProps} />);
    enter("1");
    enter("2");
    fireEvent.click(within(screen.getAllByTestId("queued-prompt-item")[0]).getByRole("button", { name: "Send now" }));
    uploadView.unmount();
    await act(async () => { rejectUpload(new Error("Upload failed")); });
    render(<ThreadComposer {...uploadProps} />);
    const rejectedItems = screen.getAllByTestId("queued-prompt-item");
    expect(rejectedItems).toHaveLength(2);
    expect(rejectedItems[0]).toHaveTextContent("1");
    expect(rejectedItems[1]).toHaveTextContent("2");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)[0]).toMatchObject({ text: "1", autoPaused: true });

    resetScenario();

    let accept!: (accepted: boolean) => void;
    const onAcceptSend = vi.fn(() => new Promise<boolean>((yes) => { accept = yes; }));
    const acceptProps = { onSend: onAcceptSend, pendingQueueKey: "chat-a", isStreaming: true };
    const acceptView = render(<ThreadComposer {...acceptProps} />);
    enter("1"); enter("2");
    fireEvent.click(within(screen.getAllByTestId("queued-prompt-item")[0]).getByRole("button", { name: "Send now" }));
    acceptView.unmount();
    render(<ThreadComposer {...acceptProps} />);
    const [sending, waiting] = screen.getAllByRole("button", { name: "Send now" });
    expect(sending).toBeDisabled();
    expect(sending).toHaveAttribute("aria-busy", "true");
    expect(waiting).toBeDisabled();
    expect(waiting).not.toHaveAttribute("aria-busy");
    fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
    expect(onAcceptSend).toHaveBeenCalledTimes(1);
    await act(async () => { accept(true); });
    expect(screen.getByRole("button", { name: "Send now" })).toBeEnabled();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("2");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toHaveLength(1);
    expect(onAcceptSend).toHaveBeenCalledTimes(1);

    resetScenario();

    const onStop = vi.fn();
    const onStopSend = vi.fn();
    const slashCommands: SlashCommand[] = [{ command: "/stop", title: "Stop", description: "Stop", icon: "square", lifecycle: "stop_active_turn", acceptsArgs: false }];
    const stopProps = { onSend: onStopSend, onStop, pendingQueueKey: "chat-a", isStreaming: true, activeTurnId: "turn-a", slashCommands };
    const stopView = render(<ThreadComposer {...stopProps} />);
    enter("1"); enter("2");
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/stop" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId("queued-prompt-item")).toHaveLength(2);
    stopView.rerender(<ThreadComposer {...stopProps} isStreaming={false} completedTurnIds={["turn-a"]} />);
    expect(onStopSend).not.toHaveBeenCalled();

    resetScenario();

    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { id: "first", text: "", images: [PNG], autoAfterTurnId: "turn-a" },
      { id: "second", text: "", images: [DOCUMENT], autoAfterTurnId: "turn-a" },
    ]));
    const onAttachmentSend = vi.fn();
    render(<ThreadComposer onSend={onAttachmentSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    expect(onAttachmentSend).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getAllByTestId("queued-prompt-item")[0]).getByRole("button", { name: "Send now" }));
    expect(onAttachmentSend).toHaveBeenCalledTimes(1);
    expect(onAttachmentSend).toHaveBeenCalledWith("", [
      expect.objectContaining({ media: expect.objectContaining({ name: "first.png" }) }),
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onAttachmentSend).toHaveBeenCalledTimes(2);
    expect(onAttachmentSend).toHaveBeenLastCalledWith("", [
      expect.objectContaining({ media: expect.objectContaining({ name: "second.txt" }) }),
    ]);

    resetScenario();

    const onRetrySend = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const retryView = render(<ThreadComposer onSend={onRetrySend} isStreaming activeTurnId="turn-a" pendingQueueKey="chat-a" />);
    enter("1"); enter("2");
    fireEvent.click(within(screen.getAllByTestId("queued-prompt-item")[0]).getByRole("button", { name: "Send now" }));
    expect(onRetrySend).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId("queued-prompt-item")).toHaveLength(2);
    retryView.rerender(<ThreadComposer onSend={onRetrySend} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    expect(onRetrySend).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
    expect(onRetrySend).toHaveBeenCalledTimes(1);
    fireEvent.click(within(screen.getAllByTestId("queued-prompt-item")[0]).getByRole("button", { name: "Send now" }));
    expect(onRetrySend).toHaveBeenCalledTimes(2);
    expect(onRetrySend).toHaveBeenLastCalledWith("1");
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("2");

    resetScenario();

    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { id: "first", text: "stopped", autoPaused: true },
    ]));
    const onPausedSend = vi.fn();
    const pausedView = render(<ThreadComposer onSend={onPausedSend} pendingQueueKey="chat-a" isStreaming activeTurnId="turn-a" />);
    enter("new input");
    pausedView.rerender(<ThreadComposer onSend={onPausedSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    expect(onPausedSend).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getAllByTestId("queued-prompt-item")[0]).getByRole("button", { name: "Send now" }));
    expect(onPausedSend).toHaveBeenCalledWith("stopped");
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onPausedSend).toHaveBeenLastCalledWith("new input");
  });
});


describe("waiting-message execution authorization", () => {
  it("retains an earlier page's completed-turn draft for manual confirmation regardless of autoSendPageId", () => {
    for (const autoSendPageId of [undefined, "earlier-page"] as const) {
      const target = mention("alpha");
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify([{
        id: "queued-prompt-1792147773397-1", text: "old instruction @alpha", images: [PNG, DOCUMENT],
        quotedContext: "original quote", sessionMentions: [target], autoAfterTurnId: "old-turn", autoSendPageId,
      }]));
      const onSend = vi.fn();
      const view = render(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" completedTurnIds={["old-turn"]} />);
      expect(screen.getByRole("group", { name: "Waiting to send" }), `page=${String(autoSendPageId)}`).toHaveTextContent("old instruction @alpha");
      expect(onSend).not.toHaveBeenCalled();
      view.rerender(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" isStreaming activeTurnId="new-turn" completedTurnIds={["old-turn"]} />);
      view.rerender(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" completedTurnIds={["old-turn", "new-turn"]} />);
      expect(onSend).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Send now" }));
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith("old instruction @alpha", [
        expect.objectContaining({ media: { data_url: PNG.dataUrl, name: PNG.name } }),
        expect.objectContaining({ media: { data_url: DOCUMENT.dataUrl, name: DOCUMENT.name } }),
      ], { quotedContext: "original quote", sessionMentions: [target] });
      resetScenario();
    }
  });

  it("revokes automatic delivery on pagehide and freeze while retaining the waiting message", () => {
    const lifecycleCases = [
      { event: "pagehide", leaveTopic: true },
      { event: "freeze", leaveTopic: false },
    ] as const;
    for (const { event, leaveTopic } of lifecycleCases) {
      const onSend = vi.fn();
      const first = render(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" isStreaming activeTurnId="turn-a" />);
      enter("confirm after returning");
      if (leaveTopic) first.unmount();
      act(() => (event === "pagehide" ? window : document).dispatchEvent(new Event(event)));
      const props = { onSend, pendingQueueKey: "chat-a", completedTurnIds: ["turn-a"] };
      if (leaveTopic) render(<ThreadComposer {...props} />);
      else first.rerender(<ThreadComposer {...props} />);
      expect(screen.getByRole("group", { name: "Waiting to send" }), event).toHaveTextContent("confirm after returning");
      expect(onSend, event).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Send now" }));
      expect(onSend, event).toHaveBeenCalledOnce();
      expect(onSend, event).toHaveBeenCalledWith("confirm after returning");
      resetScenario();
    }
  });

  it("preserves @CLI and @MCP mention metadata across queueing, merging, persistence, and send", () => {
    const cliApp: CliAppInfo = {
      name: "gimp", display_name: "GIMP", category: "image", description: "Image editing",
      requires: "", source: "harness", entry_point: "cli-anything-gimp", install_supported: true,
      installed: true, available: true, status: "installed", logo_url: null, brand_color: "#5C5543",
      skill_installed: true,
    };
    const mcpPreset: McpPresetInfo = {
      name: "browserbase", display_name: "Browserbase", category: "browser", description: "Browser automation",
      docs_url: "https://docs.browserbase.com", transport: "streamableHttp", requires: "", note: "",
      install_supported: true, installed: true, configured: true, available: true, status: "configured",
      logo_url: null, brand_color: "#111827", required_fields: [], connection_summary: "",
    };
    const onSend = vi.fn();
    const view = render(
      <ThreadComposer
        onSend={onSend}
        isStreaming
        pendingQueueKey="chat-a"
        cliApps={[cliApp]}
        mcpPresets={[mcpPreset]}
      />,
    );
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "@gim crop logo", selectionStart: 4 } });
    fireEvent.keyDown(input, { key: "Tab" });
    fireEvent.keyDown(input, { key: "Enter" });

    fireEvent.change(input, { target: { value: "@bro verify page", selectionStart: 4 } });
    fireEvent.keyDown(input, { key: "Tab" });
    fireEvent.keyDown(input, { key: "Enter" });

    view.unmount();
    render(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" />);
    const capItems = screen.getAllByTestId("queued-prompt-item");
    expect(capItems).toHaveLength(2);
    fireEvent.click(within(capItems[0]).getByRole("button", { name: "Send now" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(
      "@gimp crop logo",
      undefined,
      expect.objectContaining({
        cliApps: [expect.objectContaining({ name: "gimp", entry_point: "cli-anything-gimp" })],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend).toHaveBeenLastCalledWith(
      "@browserbase verify page",
      undefined,
      expect.objectContaining({
        mcpPresets: [expect.objectContaining({ name: "browserbase", transport: "streamableHttp" })],
      }),
    );
  });

  it("shows paused status and quoted context in QueuedPromptPreview, enforces model setup, and retains temporary queues across remounts", () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { id: "paused-1", text: "follow up", quotedContext: "Earlier assistant reply", autoPaused: true },
    ]));
    const onSend = vi.fn();
    const onModelBadgeClick = vi.fn();
    const view = render(
      <ThreadComposer
        onSend={onSend}
        pendingQueueKey="chat-a"
        modelNeedsSetup
        modelLabel="Set up model"
        onModelBadgeClick={onModelBadgeClick}
      />,
      { wrapper: ToastProvider },
    );
    const queue = screen.getByRole("group", { name: "Waiting to send" });
    expect(queue).toHaveAttribute("data-auto-paused", "true");
    expect(within(queue).getByTestId("queued-prompt-paused-badge")).toHaveTextContent("Paused");
    expect(queue).toHaveTextContent("Earlier assistant reply");

    fireEvent.click(within(queue).getByRole("button", { name: "Send now" }));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Set up a model before sending.");
    expect(screen.getByRole("group", { name: "Waiting to send" })).toBeInTheDocument();

    view.rerender(
      <ThreadComposer
        onSend={onSend}
        pendingQueueKey="chat-a"
        modelNeedsSetup={false}
        modelLabel="gpt-4o"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("follow up", undefined, { quotedContext: "Earlier assistant reply" });

    resetScenario();

    const onTempSend = vi.fn();
    const tempView = render(
      <ThreadComposer onSend={onTempSend} isStreaming temporaryQueueChatId="temp-nav-1" />,
    );
    enter("keep across temp navigation");
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("keep across temp navigation");
    expect(window.localStorage.length).toBe(0);
    tempView.unmount();

    render(<ThreadComposer onSend={onTempSend} isStreaming temporaryQueueChatId="temp-nav-1" />);
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("keep across temp navigation");
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onTempSend).toHaveBeenCalledWith("keep across temp navigation", undefined, { continueActiveTurn: true });
  });
});
