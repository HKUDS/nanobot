import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ThreadShell } from "@/components/thread/ThreadShell";
import { SessionSearchDialog } from "@/components/SessionSearchDialog";
import { ComposerDraftStore } from "@/lib/composer-draft";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import {
  findSideActions,
  makeClient,
  wrap,
  session,
  resetThreadSubtest,
  setupThreadShell,
} from "./thread-shell-fixtures";
import { transcriptFromSimpleMessages, httpJson } from "./thread-shell-payloads";

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("publishes received and live body text to local search and resends edited live user messages without losing draft", async () => {
    {
      const client = makeClient();
      const cache = new ThreadMessageCache(() => false);
      const chatId = "loaded-search";
      const fetch = vi.fn(async (input: RequestInfo | URL) => String(input).includes("/webui-thread")
        ? httpJson(transcriptFromSimpleMessages([{ role: "assistant", content: "Seeded history" }]))
        : new Response(null, { status: 404 }));
      vi.stubGlobal("fetch", fetch);
      render(wrap(client, <>
        <ThreadShell session={session(chatId)} title="Loaded topic" messageCache={cache} onToggleSidebar={() => {}} />
        <SessionSearchDialog open sessions={[session(chatId)]} activeKey={null} loading={false}
          messageCache={cache} onOpenChange={() => {}} onSelect={() => {}} />
      </>));
      const dialog = await screen.findByRole("dialog", { name: "Search" });
      const input = within(dialog).getByRole("textbox", { name: "Search" });
      fireEvent.change(input, { target: { value: "seeded history" } });
      await within(dialog).findByRole("button", { name: /Seeded history/i });
      const readsBeforeSearch = fetch.mock.calls.length;
      fireEvent.change(input, { target: { value: "fresh needle" } });
      await within(dialog).findByText("No matching topics");
      act(() => client._emitChat(chatId, { event: "message", chat_id: chatId, text: "Fresh needle from the live stream" }));
      await waitFor(() => expect(within(dialog).getByRole("button", { name: /Fresh needle from the live stream/i })).toBeVisible());
      expect(fetch).toHaveBeenCalledTimes(readsBeforeSearch);
      await resetThreadSubtest();
    }

    const client = Object.assign(makeClient(), { requestMutation: vi.fn().mockResolvedValue({ accepted: true }) });
    const chat_id = "editable";
    render(wrap(client, <ThreadShell session={session(chat_id)} title="Editable history" onToggleSidebar={() => {}} />));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Unsent follow-up" } });
    act(() => {
      client._emitChat(chat_id, { event: "user_message", chat_id, turn_id: "first", starts_turn: true, turn_seq: 1, text: "First question" });
      client._emitChat(chat_id, { event: "turn_end", chat_id, turn_id: "first", turn_seq: 2 });
    });
    const actions = await findSideActions("First question");
    fireEvent.click(within(actions).getByRole("button", { name: "Edit message" }));
    const editor = screen.getByRole("textbox", { name: "Edit message" });
    const replaceWarning = screen.getByText("Replaces the conversation from here.");
    expect(replaceWarning).toBeVisible();
    expect(replaceWarning).not.toHaveClass("sr-only");
    fireEvent.change(editor, { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "Resend" })).toBeDisabled();
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    expect(client.requestMutation).not.toHaveBeenCalled();
    fireEvent.change(editor, { target: { value: "Edited question" } });
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(editor).not.toBeInTheDocument());
    expect(client.requestMutation).toHaveBeenCalledWith("chat.edit", {
      chat_id, turn_id: expect.any(String), text: "Edited question", source_id: "user:first",
    });
    expect(screen.getByRole("textbox")).toHaveValue("Unsent follow-up");
  });

  it("gates editing on the live turn without losing a draft and keeps field validation inline", async () => {
    const requestMutation = vi.fn().mockRejectedValueOnce(new Error("edit_text_too_large"));
    const client = Object.assign(makeClient(), { requestMutation });
    const chat_id = "busy-edit";
    render(wrap(client, <ThreadShell session={session(chat_id)} title="Busy edit" onToggleSidebar={() => {}} />));
    const start = (turn_id: string) => act(() => client._emitChat(chat_id, {
      event: "delta", chat_id, turn_id, stream_id: turn_id, turn_seq: 2, text: "Working",
    }));
    const finish = (turn_id: string) => act(() => client._emitChat(chat_id, { event: "turn_end", chat_id, turn_id, turn_seq: 3 }));
    act(() => client._emitChat(chat_id, { event: "user_message", chat_id, turn_id: "first", starts_turn: true, turn_seq: 1, text: "First question" }));
    start("first");
    const actions = await findSideActions("First question");
    expect(within(actions).queryByRole("button", { name: "Edit message" })).toBeNull();
    finish("first");
    act(() => client._emitChat(chat_id, { event: "user_message", chat_id, turn_id: "cmd", starts_turn: true, turn_seq: 1, text: "/command" }));
    finish("cmd");
    const commandActions = await findSideActions("/command");
    expect(within(commandActions).getByRole("button", { name: "Edit message" })).toBeDisabled();
    fireEvent.click(within(actions).getByRole("button", { name: "Edit message" }));
    const editor = screen.getByRole("textbox", { name: "Edit message" });
    const resend = screen.getByRole("button", { name: "Resend" });
    fireEvent.change(editor, { target: { value: "Preserve this edit" } });
    start("second");
    expect(resend).toBeDisabled();
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    expect(editor).not.toHaveAttribute("aria-invalid", "true");
    expect(editor).toHaveValue("Preserve this edit");
    expect(requestMutation).not.toHaveBeenCalled();

    finish("second");
    fireEvent.change(editor, { target: { value: "/command" } });
    fireEvent.click(resend);
    expect(editor).toHaveAttribute("aria-invalid", "true");
    expect(editor).toHaveAccessibleDescription("Commands cannot be edited or resent here.");
    expect(requestMutation).not.toHaveBeenCalled();
    fireEvent.change(editor, { target: { value: "Edited text" } });
    expect(editor).not.toHaveAttribute("aria-invalid", "true");
    fireEvent.click(resend);
    await waitFor(() => expect(editor).toHaveAccessibleDescription("The edited message exceeds the text limit."));
    expect(editor).toHaveValue("Edited text");
    expect(editor).toHaveAttribute("aria-invalid", "true");
  });

  it("resends edited attachment captions by source identity when attachments are available or unavailable", async () => {
    for (const { text, available } of [
      { text: "", available: true },
      { text: "New caption", available: false },
    ]) {
      const requestMutation = available ? vi.fn().mockResolvedValue({ accepted: true }) : vi.fn().mockRejectedValue(new Error("edit_attachments_unavailable"));
      const client = Object.assign(makeClient(), { requestMutation });
      const chat_id = "edit-caption";
      render(wrap(client, <ThreadShell session={session(chat_id)} title="Attachments" onToggleSidebar={() => {}} />));
      act(() => {
        client._emitChat(chat_id, { event: "user_message", chat_id, turn_id: "first", starts_turn: true, turn_seq: 1, text: "Caption",
          media_urls: [{ kind: "file", url: "/media/notes", name: "notes.pdf" }] });
        client._emitChat(chat_id, { event: "turn_end", chat_id, turn_id: "first", turn_seq: 2 });
      });
      const actions = await findSideActions("Caption");
      fireEvent.click(within(actions).getByRole("button", { name: "Edit message" }));
      const editor = screen.getByRole("textbox", { name: "Edit message" });
      fireEvent.change(editor, { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "Resend" }));
      expect(requestMutation, String(available)).toHaveBeenCalledWith("chat.edit", {
        chat_id, turn_id: expect.any(String), text, source_id: "user:first",
      });
      if (available) {
        await waitFor(() => expect(editor).not.toBeInTheDocument());
      } else {
        const notice = await screen.findByText(/An original attachment is unavailable/);
        expect(notice.closest('[data-toast-viewport="thread"]')).not.toBeNull();
        expect(editor).not.toHaveAttribute("aria-invalid", "true");
        expect(editor).toHaveValue(text);
        expect(screen.getByRole("button", { name: "notes.pdf" })).toBeVisible();
      }
      await resetThreadSubtest();
    }
  });

  it("restores failed landing attachment drafts and clears welcome drafts after delayed new-chat sends", async () => {
    {
      const client = { ...makeClient(), sendAttachments: vi.fn().mockRejectedValue(new Error("file not found")) };
      const store = new ComposerDraftStore();
      store.set("new:chat", {
        text: "keep the first draft", sessionMentions: [], quotedContext: null,
        attachments: [{ path: "/project/video.mp4", name: "video.mp4", size: 8, mime: "video/mp4", kind: "video", url: "" }],
      });
      const onCreateChat = vi.fn().mockResolvedValue("created");
      const shell = (id: string | null) => wrap(client, <ThreadShell session={id ? session(id) : null}
        title="First attachment" draftStore={store} onToggleSidebar={() => {}} onCreateChat={onCreateChat} />);
      const view = render(shell(null));
      await screen.findByTestId("composer-chip");
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(onCreateChat).toHaveBeenCalledTimes(1));
      view.rerender(shell("created"));
      await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("keep the first draft"));
      expect(within(await screen.findByTestId("composer-chip")).getByRole("button", { name: "video.mp4" })).toBeVisible();
      expect(screen.getByRole("alert")).toHaveTextContent("file not found");
      expect(store.get("websocket:created")).toMatchObject({
        text: "keep the first draft",
        attachments: [{ path: "/project/video.mp4", name: "video.mp4", kind: "video" }],
      });
      expect(store.has("new:chat")).toBe(false);
      client.sendAttachments.mockResolvedValue(undefined);
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument());
      expect(screen.getByRole("textbox")).toHaveValue("");
      expect(client.sendAttachments).toHaveBeenCalledTimes(2);
      await resetThreadSubtest();
    }

    const client = makeClient();
    const store = new ComposerDraftStore();
    let completeCreate!: (id: string) => void;
    const onCreateChat = vi.fn(() => new Promise<string>((resolve) => { completeCreate = resolve; }));
    const shell = (id: string | null) => wrap(client,
      <ThreadShell session={id ? session(id) : null} title="Draft race" draftStore={store}
        onToggleSidebar={() => {}} onCreateChat={onCreateChat} />);
    const view = render(shell(null));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "original first message" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onCreateChat).toHaveBeenCalledTimes(1);
    view.rerender(shell("other"));
    view.rerender(shell(null));
    expect(store.get("new:chat")?.text).toBe("original first message");
    expect(screen.getByText("original first message")).toBeVisible();
    await act(async () => {
      view.rerender(shell("created"));
      completeCreate("created");
    });
    await waitFor(() => expect(client.sendMessage).toHaveBeenCalledWith(
      "created", "original first message", undefined, expect.anything()));
    view.unmount();
    expect(new ComposerDraftStore().get("new:chat", true)).toBeUndefined();
  });

  it("clears the composer immediately on attachment send, recalls failed uploads when empty, and offers toast retry when a new draft is started", async () => {
    let finishFirstUpload!: () => void;
    let failFirstUpload!: (error: Error) => void;
    const client = {
      ...makeClient(),
      sendAttachments: vi.fn(() => new Promise<void>((resolve, reject) => {
        finishFirstUpload = resolve;
        failFirstUpload = reject;
      })),
    };
    const store = new ComposerDraftStore();
    store.set("websocket:active-attach", {
      text: "inspect this clip",
      sessionMentions: [],
      quotedContext: null,
      attachments: [{ path: "/project/demo.mp4", name: "demo.mp4", size: 12, mime: "video/mp4", kind: "video", url: "" }],
    });
    render(wrap(client, (
      <ThreadShell
        session={session("active-attach")}
        title="Attachment handoff"
        draftStore={store}
        onToggleSidebar={() => {}}
      />
    )));
    await screen.findByTestId("composer-chip");
    expect(screen.getByRole("textbox")).toHaveValue("inspect this clip");

    // 1. At t=0 on Send, composer clears immediately and stays unlocked while upload is pending.
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(client.sendAttachments).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.getByRole("textbox")).not.toBeDisabled();
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    expect(screen.getByText("inspect this clip")).toBeVisible();

    // 2. Upload failure while composer is empty recalls the single copy back into the composer.
    await act(async () => {
      failFirstUpload(new Error("upload interrupted"));
    });
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("inspect this clip"));
    expect(within(await screen.findByTestId("composer-chip")).getByRole("button", { name: "demo.mp4" })).toBeVisible();
    // Recalled out of the thread so there is never a duplicate failed bubble alongside the composer draft.
    expect(screen.queryAllByText("inspect this clip")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("upload interrupted");

    // 3. Re-send, then start typing a new draft in the composer before the upload fails.
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(client.sendAttachments).toHaveBeenCalledTimes(2);
    const nextInput = screen.getByRole("textbox");
    expect(nextInput).toHaveValue("");
    fireEvent.change(nextInput, { target: { value: "follow-up question in progress" } });

    const secondTurnId = (client.sendAttachments.mock.calls[1] as unknown[])[3] as { turnId: string };
    await act(async () => {
      client._emitError({
        kind: "turn_rejected",
        detail: "attachment_rejected",
        reason: "temporary 503",
        chatId: "active-attach",
        turnId: secondTurnId.turnId,
      });
      failFirstUpload(new Error("temporary 503"));
    });
    // New composer draft is preserved untouched; failed bubble stays in thread and Toast offers Retry.
    expect(screen.getByRole("textbox")).toHaveValue("follow-up question in progress");
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    const retryBtn = await screen.findByRole("button", { name: "Retry" });

    fireEvent.click(retryBtn);
    expect(client.sendAttachments).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("textbox")).toHaveValue("follow-up question in progress");
    await act(async () => {
      finishFirstUpload();
    });
  });

  it("persists regular and new-topic drafts across reloads while excluding temporary chats and scoping quotes per session", async () => {
    for (const temporary of [false, true]) {
      const client = makeClient();
      let draftStore = new ComposerDraftStore();
      draftStore.set("websocket:reload-draft", {
        text: "original", attachments: [], sessionMentions: [], quotedContext: "quoted answer",
      });
      const shell = () => wrap(client, (
        <ThreadShell session={session("reload-draft")} title="Reload test" temporary={temporary}
          draftStore={draftStore} onToggleSidebar={() => {}} />
      ));
      const first = render(shell());
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "  unsent draft\n第二行" } });
      first.unmount();
      draftStore = new ComposerDraftStore();
      const reloaded = render(shell());
      expect(screen.getByRole("textbox"), String(temporary)).toHaveValue(temporary ? "" : "  unsent draft\n第二行");
      if (temporary) {
        expect(screen.queryByLabelText("Quoted context")).not.toBeInTheDocument();
      } else {
        expect(screen.getByLabelText("Quoted context")).toHaveTextContent("quoted answer");
        fireEvent.click(screen.getByRole("button", { name: "Send message" }));
        await waitFor(() => expect(client.sendMessage).toHaveBeenCalled());
        reloaded.unmount();
        draftStore = new ComposerDraftStore();
        render(shell());
        expect(screen.getByRole("textbox")).toHaveValue("");
        expect(screen.queryByLabelText("Quoted context")).not.toBeInTheDocument();
      }
      await resetThreadSubtest();

      const newClient = makeClient();
      const newShell = () => wrap(newClient, (
        <ThreadShell session={null} title="New topic" temporaryChatEnabled={temporary}
          draftStore={new ComposerDraftStore()} onToggleSidebar={() => {}} />
      ));
      const firstNew = render(newShell());
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "new topic draft" } });
      firstNew.unmount();
      render(newShell());
      expect(screen.getByRole("textbox"), `new:${temporary}`).toHaveValue(temporary ? "" : "new topic draft");
      await resetThreadSubtest();

      const scopeClient = makeClient();
      const scopedStore = new ComposerDraftStore([
        ["websocket:draft-a", { text: "draft A", attachments: [], sessionMentions: [], quotedContext: "quote A" }],
        ["websocket:draft-b", { text: "draft B", attachments: [], sessionMentions: [], quotedContext: "quote B" }],
      ]);
      const scopedShell = (chatId: string) => wrap(scopeClient, (
        <ThreadShell session={session(chatId)} title="Draft test" temporary={temporary}
          draftStore={scopedStore} onToggleSidebar={() => {}} />
      ));
      const view = render(scopedShell("draft-a"));
      expect(screen.getByRole("textbox")).toHaveValue("draft A");
      expect(screen.getByLabelText("Quoted context")).toHaveTextContent("quote A");
      fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
      view.rerender(scopedShell("draft-b"));
      expect(screen.getByRole("textbox")).toHaveValue("draft B");
      expect(screen.getByLabelText("Quoted context")).toHaveTextContent("quote B");
      view.rerender(scopedShell("draft-a"));
      expect(screen.getByRole("textbox")).toHaveValue("draft A");
      expect(screen.queryByLabelText("Quoted context")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(scopeClient.sendMessage).toHaveBeenCalled());
      view.rerender(scopedShell("draft-b"));
      view.rerender(scopedShell("draft-a"));
      expect(screen.getByRole("textbox")).toHaveValue("");
      expect(scopedStore.has("websocket:draft-a")).toBe(false);
      await resetThreadSubtest();
    }
  });
});
