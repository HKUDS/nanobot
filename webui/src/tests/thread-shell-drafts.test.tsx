import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadShell } from "@/components/thread/ThreadShell";
import { SessionSearchDialog } from "@/components/SessionSearchDialog";
import { ComposerDraftStore } from "@/lib/composer-draft";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { findSideActions, makeClient, wrap, session, resetThreadSubtest, setupThreadShell, expectSendMessageWithTurn } from "./thread-shell-fixtures";
import { transcriptFromSimpleMessages, httpJson, streamedThreadPayload, type StreamedFixtureRow } from "./thread-shell-payloads";
import { Profiler } from "react";
import { ThreadTranscript } from "@/lib/thread-transcript";
import type { ThreadProjectionEvent, WebuiThreadPersistedPayload } from "@/lib/types";
import { canonicalThreadPayload } from "./thread-test-payload";
import { persistedCanonicalRunState } from "@/lib/canonical-run-snapshot";
import { focusWithTab } from "./focus-with-tab";
import { ToastProvider } from "@/components/ui/toast";
import i18n from "@/i18n";
import { modelSettings } from "./thread-shell-settings";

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
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(editor).toHaveAttribute("aria-invalid", "true");
    expect(editor).toHaveAccessibleDescription("Commands cannot be edited or resent here.");
    expect(requestMutation).not.toHaveBeenCalled();
    fireEvent.change(editor, { target: { value: "Edited text" } });
    expect(editor).not.toHaveAttribute("aria-invalid", "true");
    fireEvent.click(resend);
    expect(requestMutation).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Resend" }));
    await waitFor(() => expect(editor).toHaveAccessibleDescription("The edited message exceeds the text limit."));
    expect(editor).toHaveValue("Edited text");
    expect(editor).toHaveAttribute("aria-invalid", "true");
  });

  it("confirms edits that discard downstream turns, spaces edit actions, and ignores code or decorator @ tokens", async () => {
    {
      const requestMutation = vi.fn().mockResolvedValue({ accepted: true });
      const client = Object.assign(makeClient(), { requestMutation });
      const chat_id = "confirm-truncate";
      render(wrap(client, <ThreadShell session={session(chat_id)} title="Confirm truncation" onToggleSidebar={() => {}} />));
      act(() => {
        client._emitChat(chat_id, { event: "user_message", chat_id, turn_id: "t1", starts_turn: true, turn_seq: 1, text: "First question" });
        client._emitChat(chat_id, { event: "message", chat_id, turn_id: "t1", turn_seq: 2, text: "First reply" });
        client._emitChat(chat_id, { event: "turn_end", chat_id, turn_id: "t1", turn_seq: 3 });
        client._emitChat(chat_id, { event: "user_message", chat_id, turn_id: "t2", starts_turn: true, turn_seq: 1, text: "Follow-up question" });
        client._emitChat(chat_id, { event: "message", chat_id, turn_id: "t2", turn_seq: 2, text: "Follow-up reply" });
        client._emitChat(chat_id, { event: "turn_end", chat_id, turn_id: "t2", turn_seq: 3 });
      });

      const actions = await findSideActions("First question");
      fireEvent.click(within(actions).getByRole("button", { name: "Edit message" }));
      const editor = screen.getByRole("textbox", { name: "Edit message" });
      const resend = screen.getByRole("button", { name: "Resend" });
      const cancel = screen.getByRole("button", { name: "Cancel" });
      const actionsGroup = resend.closest("div");
      expect(actionsGroup).toBe(cancel.closest("div"));
      expect(actionsGroup).toHaveClass("gap-3");
      expect(actionsGroup).not.toHaveClass("gap-1");

      fireEvent.change(editor, { target: { value: "Revised first question" } });
      fireEvent.click(resend);
      expect(requestMutation).not.toHaveBeenCalled();
      const dialog = screen.getByRole("alertdialog", { name: "Replace later messages?" });
      expect(within(dialog).getByText("Resending this edited message discards all subsequent replies and cannot be undone.")).toBeVisible();

      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(requestMutation).not.toHaveBeenCalled();
      expect(editor).toHaveValue("Revised first question");

      fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
      const confirmDialog = screen.getByRole("alertdialog", { name: "Replace later messages?" });
      fireEvent.click(within(confirmDialog).getByRole("button", { name: "Resend" }));
      await waitFor(() => expect(editor).not.toBeInTheDocument());
      expect(requestMutation).toHaveBeenCalledTimes(1);
      expect(requestMutation).toHaveBeenCalledWith("chat.edit", {
        chat_id, turn_id: expect.any(String), text: "Revised first question", source_id: "user:t1",
      });
      await resetThreadSubtest();
    }

    const requestMutation = vi.fn().mockResolvedValue({ accepted: true });
    const client = Object.assign(makeClient(), { requestMutation });
    const chat_id = "edit-decorators";
    render(wrap(client, <ThreadShell session={session(chat_id)} title="Decorator edits" onToggleSidebar={() => {}} />));
    const initialCode = "Fix this model:\n@dataclass\nclass User:\n    name: str";
    act(() => {
      client._emitChat(chat_id, { event: "user_message", chat_id, turn_id: "d1", starts_turn: true, turn_seq: 1, text: initialCode });
      client._emitChat(chat_id, { event: "turn_end", chat_id, turn_id: "d1", turn_seq: 2 });
    });

    const actions = await findSideActions(/Fix this model/);
    const editBtn = within(actions).getByRole("button", { name: "Edit message" });
    expect(editBtn).toBeEnabled();
    fireEvent.click(editBtn);
    const editor = screen.getByRole("textbox", { name: "Edit message" });
    const resend = screen.getByRole("button", { name: "Resend" });

    for (const blocked of [
      "Ask @agent to review",
      "```python\n@dataclass\n```\nAsk @agent",
      "@agent\nget the latest logs",
    ]) {
      fireEvent.change(editor, { target: { value: blocked } });
      fireEvent.click(resend);
      expect(editor, blocked).toHaveAttribute("aria-invalid", "true");
      expect(editor, blocked).toHaveAccessibleDescription("Editing session, App or MCP mentions is not supported yet.");
      expect(requestMutation, blocked).not.toHaveBeenCalled();
    }

    const validEdit = [
      "Please review `@Component` and:",
      "```python",
      "@dataclass",
      "class User:",
      "    name: str",
      "```",
      "@Component({ selector: 'app-root' })",
      "export class AppComponent {}",
      "@Override",
      "public String toString() { return \"\"; }",
    ].join("\n");
    fireEvent.change(editor, { target: { value: validEdit } });
    fireEvent.click(resend);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() => expect(editor).not.toBeInTheDocument());
    expect(requestMutation).toHaveBeenCalledWith("chat.edit", {
      chat_id, turn_id: expect.any(String), text: validEdit, source_id: "user:d1",
    });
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
    const shell = (id: string) => wrap(client, (
      <ThreadShell
        session={session(id)}
        title="Attachment handoff"
        draftStore={store}
        onToggleSidebar={() => {}}
      />
    ));
    const view = render(shell("active-attach"));
    const reopen = () => {
      view.rerender(shell("other"));
      view.rerender(shell("active-attach"));
    };
    await screen.findByTestId("composer-chip");
    expect(screen.getByRole("textbox")).toHaveValue("inspect this clip");

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(client.sendAttachments).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.getByRole("textbox")).not.toBeDisabled();
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    expect(screen.getByText("inspect this clip")).toBeVisible();
    reopen();

    await act(async () => {
      failFirstUpload(new Error("upload interrupted"));
    });
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("inspect this clip"));
    expect(within(await screen.findByTestId("composer-chip")).getByRole("button", { name: "demo.mp4" })).toBeVisible();
    expect(screen.queryAllByText("inspect this clip")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("upload interrupted");

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(client.sendAttachments).toHaveBeenCalledTimes(2);
    reopen();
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

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("keeps repeated guidance order and newer live output with stable raw-turn and session-message sources", async () => {
    for (const guidanceIdentity of ["raw-turn", "session-message"] as const) {
      const client = makeClient();
      const chatId = "completed-guidance-new-tail";
      const turnId = "completed-guided-turn";
      const guidanceRows = ["guidance-input", "repeated-guidance-input"].map((id): StreamedFixtureRow => ({
        role: "user", content: "supplemental guidance", startsTurn: false, activeTurnId: turnId,
        ...(guidanceIdentity === "raw-turn"
          ? { turnId: id }
          : { sessionMessage: { message_id: id, session: { id: "guidance-session", name: "Guidance" } } }),
      }));
      let historyCalls = 0;
      let resolveRefresh!: (response: ReturnType<typeof httpJson>) => void;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (!String(input).includes(`websocket%3A${chatId}/webui-thread`)) {
          return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
        }
        historyCalls += 1;
        if (historyCalls === 1) return Promise.resolve(httpJson({
          ...streamedThreadPayload(chatId, [{ role: "user", content: "guided question", turnId }]),
          has_pending_tool_calls: true,
        }));
        return new Promise<ReturnType<typeof httpJson>>((resolve) => { resolveRefresh = resolve; });
      }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Guided turn" onToggleSidebar={() => {}} />));
      await screen.findByText("guided question");
      act(() => {
        client._emitChat(chatId, {
          event: "goal_status", chat_id: chatId, status: "running", started_at: 1_700, turn_id: turnId,
        });
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, text: "first partial segment", turn_id: turnId,
          turn_seq: 2, stream_id: "guided-first-answer",
        });
      });
      await screen.findByText("first partial segment");
      act(() => {
        client._emitChat(chatId, {
          event: "stream_end", chat_id: chatId, turn_id: turnId, resuming: true,
          turn_seq: 3, stream_id: "guided-first-answer", text: "first partial segment",
        });
        for (const event of streamedThreadPayload(chatId, guidanceRows).events) client._emitChat(chatId, event);
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, turn_id: turnId, text: "last partial segment",
          turn_seq: 4, stream_id: "guided-last-answer",
        });
      });
      await screen.findByText("last partial segment");
      act(() => client._emitSessionUpdate(chatId, "thread"));
      await waitFor(() => expect(historyCalls).toBe(2));
      act(() => client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: turnId, turn_seq: 6 }));
      fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "new local question" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      const newerTurnId = client.sendMessage.mock.calls[0]?.[3]?.turnId;
      expect(newerTurnId).toBeTruthy();
      act(() => {
        client._emitChat(chatId, {
          event: "goal_status", chat_id: chatId, status: "running", started_at: 2_000, turn_id: newerTurnId,
        });
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, turn_id: newerTurnId, text: "newer live reply",
          turn_seq: 2, stream_id: "newer-guidance-answer",
        });
      });
      await screen.findByText("newer live reply");
      await act(async () => resolveRefresh(httpJson({
        ...streamedThreadPayload(chatId, [
          { role: "user", content: "guided question", turnId },
          { role: "assistant", content: "canonical first segment", turnId, streamId: "guided-first-answer" },
          ...guidanceRows,
          { role: "assistant", content: "canonical final segment", turnId, streamId: "guided-last-answer", textSeq: 4, endSeq: 5 },
        ], [turnId]),
        has_pending_tool_calls: false,
      })));
      const first = await screen.findByText("canonical first segment");
      const guidance = screen.getAllByText("supplemental guidance");
      const final = screen.getByText("canonical final segment");
      const newer = screen.getByText("newer live reply");
      expect(guidance).toHaveLength(2);
      expect(first.compareDocumentPosition(guidance[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(guidance[0].compareDocumentPosition(guidance[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(guidance[1].compareDocumentPosition(final) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(final.compareDocumentPosition(newer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByText("first partial segment")).not.toBeInTheDocument();
      expect(screen.queryByText("last partial segment")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      act(() => {
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, turn_id: turnId, text: "obsolete delayed delta",
          turn_seq: 7, stream_id: "guided-last-answer",
        });
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, turn_id: newerTurnId, text: " continued",
          turn_seq: 3, stream_id: "newer-guidance-answer",
        });
      });
      await screen.findByText("newer live reply continued");
      expect(screen.queryByText(/obsolete delayed delta/)).not.toBeInTheDocument();
      expect(screen.queryByText("newer live reply")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }
  });

  it("keeps canonical completed turns and guidance after an older cached pagination prefix", async () => {
    {
      const client = makeClient();
      const chatId = "completed-window-order";
      const completedTurnId = "completed-cached-turn";
      const unseenTurnId = "other-tab-completed-turn";
      const newerTurnId = "new-local-turn";
      const messageCache = new ThreadMessageCache(() => false);
      const owner = new ThreadTranscript([
        { id: "older-page", role: "assistant", content: "older paginated answer", createdAt: 1 },
      ]);
      const cachedEvents = [
        { event: "user_message", chat_id: chatId, turn_id: completedTurnId, turn_seq: 1, text: "completed question", starts_turn: true },
        { event: "delta", chat_id: chatId, turn_id: completedTurnId, turn_seq: 2, stream_id: "completed-cached-answer", text: "outdated prefix" },
        { event: "user_message", chat_id: chatId, turn_id: newerTurnId, turn_seq: 1, text: "new local question", starts_turn: true },
        { event: "delta", chat_id: chatId, turn_id: newerTurnId, turn_seq: 2, stream_id: "new-local-answer", text: "new local stream" },
      ] satisfies ThreadProjectionEvent[];
      cachedEvents.forEach((event, index) => owner.project(event, { createId: () => `cached-${index}`, now: index + 2 }));
      messageCache.set(`websocket:${chatId}`, owner.save());
      client._emitChat(chatId, {
        event: "goal_status", chat_id: chatId, turn_id: newerTurnId, status: "running", started_at: 2_000,
      });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (!String(input).includes(`websocket%3A${chatId}/webui-thread`)) {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        return httpJson({
          ...streamedThreadPayload(chatId, [
            { role: "user", content: "completed question", turnId: completedTurnId },
            { role: "assistant", content: "completed reply", turnId: completedTurnId, streamId: "completed-cached-answer" },
            { role: "user", content: "other tab question", turnId: unseenTurnId },
            { role: "assistant", content: "other tab completed reply", turnId: unseenTurnId, streamId: "other-tab-answer" },
          ], [completedTurnId, unseenTurnId]),
          has_pending_tool_calls: false,
          completed_turn_ids: [completedTurnId, unseenTurnId],
          page: { before_cursor: "older-page", has_more_before: true, user_message_offset: 25 },
        });
      }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Completed latest window" messageCache={messageCache} onToggleSidebar={() => {}} />));
      const completed = await screen.findByText("completed reply");
      const older = screen.getByText("older paginated answer");
      const other = screen.getByText("other tab completed reply");
      const newer = screen.getByText("new local stream");
      expect(older.compareDocumentPosition(completed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(completed.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(other.compareDocumentPosition(newer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByText("outdated prefix")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      await resetThreadSubtest();
    }

    for (const guidanceIdentity of ["raw-turn", "session-message"] as const) {
      const client = makeClient();
      const chatId = "completed-guidance-paged-prefix";
      const guidanceRow: StreamedFixtureRow = {
        role: "user", content: "continue", startsTurn: false, activeTurnId: "main",
        ...(guidanceIdentity === "raw-turn"
          ? { turnId: "guidance" }
          : { sessionMessage: { message_id: "cached-guidance", session: { id: "guidance-session", name: "Guidance" } } }),
      };
      const messageCache = new ThreadMessageCache(() => false);
      const owner = new ThreadTranscript([
        { id: "old-user", role: "user", content: "continue", createdAt: 1 },
        { id: "old-answer", role: "assistant", content: "older answer", createdAt: 2 },
      ]);
      const cachedEvents = [
        { event: "user_message", chat_id: chatId, turn_id: "main", turn_seq: 1, text: "current question", starts_turn: true },
        { event: "delta", chat_id: chatId, turn_id: "main", turn_seq: 2, stream_id: "main-first-answer", text: "first partial" },
        ...streamedThreadPayload(chatId, [guidanceRow]).events,
        { event: "delta", chat_id: chatId, turn_id: "main", turn_seq: 4, stream_id: "main-last-answer", text: "last partial" },
        { event: "user_message", chat_id: chatId, turn_id: "new", turn_seq: 1, text: "new question", starts_turn: true },
        { event: "delta", chat_id: chatId, turn_id: "new", turn_seq: 2, stream_id: "new-live-answer", text: "new live answer" },
      ] satisfies ThreadProjectionEvent[];
      cachedEvents.forEach((event, index) => owner.project(event, { createId: () => `cached-${index}`, now: index + 3 }));
      messageCache.set(`websocket:${chatId}`, owner.save());
      client._emitChat(chatId, {
        event: "goal_status", chat_id: chatId, turn_id: "new", status: "running", started_at: 2_000,
      });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (!String(input).includes(`websocket%3A${chatId}/webui-thread`)) {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        return httpJson({
          ...streamedThreadPayload(chatId, [
            { role: "user", content: "current question", turnId: "main" },
            { role: "assistant", content: "completed first", turnId: "main", streamId: "main-first-answer" },
            guidanceRow,
            { role: "assistant", content: "completed last", turnId: "main", streamId: "main-last-answer", textSeq: 4, endSeq: 5 },
          ], ["main"]),
          has_pending_tool_calls: false,
          completed_turn_ids: ["main"],
          page: { before_cursor: "older-page", has_more_before: true, user_message_offset: 25 },
        });
      }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Completed paged guidance" messageCache={messageCache} onToggleSidebar={() => {}} />));
      await screen.findByText("completed last");
      const messages = [
        ...screen.getAllByText("continue"),
        ...["older answer", "current question", "completed first", "completed last", "new question", "new live answer"]
          .map((text) => screen.getByText(text)),
      ];
      messages.sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
      expect(messages.map((message) => message.textContent)).toEqual([
        "continue", "older answer", "current question", "completed first",
        "continue", "completed last", "new question", "new live answer",
      ]);
      expect(screen.queryByText("first partial")).not.toBeInTheDocument();
      expect(screen.queryByText("last partial")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      act(() => client._emitChat(chatId, {
        event: "delta", chat_id: chatId, turn_id: "new", text: " continued",
        turn_seq: 3, stream_id: "new-live-answer",
      }));
      await screen.findByText("new live answer continued");
      await resetThreadSubtest();
    }
  });

  it("loads running history without settling active turns and prepends earlier history while preserving the cursor", async () => {
    for (const turnId of ["persisted-turn", "recovery:restored-turn"]) {
      const client = makeClient();
      const chatId = "running-history";
      client._emitChat(chatId, {
        event: "goal_status", chat_id: chatId, status: "running", started_at: 1_700, turn_id: turnId,
      });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes(`websocket%3A${chatId}/webui-thread`)) {
          return httpJson({
            ...streamedThreadPayload(chatId, [
              { role: "user", content: "previous question", turnId: "finished-turn" },
              { role: "assistant", content: "previous answer", turnId: "finished-turn", streamId: "finished-answer" },
              { role: "user", content: "current question", turnId: "persisted-turn" },
              { role: "assistant", content: "saved answer prefix", turnId: "persisted-turn", streamId: "saved-answer" },
            ], ["finished-turn"]),
            completed_turn_ids: ["finished-turn"],
            has_pending_tool_calls: true,
            active_turn_id: turnId,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Running history" onToggleSidebar={() => {}} />));
      await screen.findByText("previous answer");
      expect(screen.getByText("current question")).toBeInTheDocument();
      expect(screen.getByText("saved answer prefix")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      expect(client.reconcileCanonicalCompletion).not.toHaveBeenCalled();
      expect(client.getRunState(chatId).startedAt).toBe(1_700);
      const input = screen.getByRole("textbox", { name: "Message input" });
      fireEvent.change(input, { target: { value: "queued guidance" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(client.sendMessage).not.toHaveBeenCalled();
      act(() => client._emitChat(chatId, {
        event: "delta", chat_id: chatId, turn_id: turnId, text: "continued",
        turn_seq: 4, stream_id: "continued-answer",
      }));
      await screen.findByText("continued");
      act(() => client._emitChat(chatId, {
        event: "delta", chat_id: chatId, turn_id: turnId, text: " answer",
        turn_seq: 5, stream_id: "continued-answer",
      }));
      await screen.findByText("continued answer");
      expect(screen.getByText("saved answer prefix")).toBeInTheDocument();
      expect(client.sendMessage).not.toHaveBeenCalled();
      await resetThreadSubtest();
    }

    const client = makeClient();
    const chatId = "running-paged-history";
    const turnId = "current-turn";
    client._emitChat(chatId, {
      event: "goal_status", chat_id: chatId, status: "running", started_at: 1_700, turn_id: turnId,
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.includes(`websocket%3A${chatId}/webui-thread`)) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (url.includes("before=")) {
        return httpJson(canonicalThreadPayload({
          schemaVersion: 3,
          messages: [
            { id: "older-user", role: "user", content: "older question", turnId: "older-turn", createdAt: 1 },
            { id: "older-answer", role: "assistant", content: "older answer", turnId: "older-turn", createdAt: 2 },
          ],
          has_pending_tool_calls: false,
          completed_turn_ids: ["older-turn"],
          page: { before_cursor: null, has_more_before: false, user_message_offset: 0 },
        }));
      }
      return httpJson({
        ...transcriptFromSimpleMessages([{ role: "user", content: "current question", turnId }]),
        has_pending_tool_calls: true,
        active_turn_id: turnId,
        completed_turn_ids: [],
        page: { before_cursor: "older-page", has_more_before: true, user_message_offset: 1 },
      });
    }));
    const { container } = render(wrap(client, <ThreadShell session={session(chatId)} title="Running paged history" onToggleSidebar={() => {}} />));
    await screen.findByText("current question");
    act(() => client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: turnId, text: "live answer" }));
    await screen.findByText("live answer");
    fireEvent.wheel(container.querySelector(".thread-message-viewport")!, { deltaY: -100 });
    const older = await screen.findByText("older answer");
    const current = screen.getByText("current question");
    expect(older.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("live answer")).toBeInTheDocument();
    expect(client.reconcileCanonicalCompletion).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    act(() => client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: turnId, text: " continued" }));
    await screen.findByText("live answer continued");
    expect(screen.getAllByText("older answer")).toHaveLength(1);
  });

  it("atomically publishes older-page rows and loading completion across visible, hidden, empty, and failed pages", async () => {
    const cases = [
      { name: "visible rows after a hidden command prefix", rows: [
        { role: "user" as const, content: "/model hidden", turnId: "webui-system:model" },
        { role: "assistant" as const, content: "hidden model response", turnId: "webui-system:model" },
        { role: "user" as const, content: "older question", turnId: "older-turn" },
        { role: "assistant" as const, content: "older answer", turnId: "older-turn" },
      ], expectVisible: true, error: false },
      { name: "a page containing only hidden command rows", rows: [
        { role: "user" as const, content: "/model hidden", turnId: "webui-system:model" },
        { role: "assistant" as const, content: "hidden model response", turnId: "webui-system:model" },
      ], expectVisible: false, error: false },
      { name: "an empty successful page", rows: [], expectVisible: false, error: false },
      { name: "a failed page", rows: [], expectVisible: false, error: true },
    ];
    for (const { rows, expectVisible, error } of cases) {
      const client = makeClient();
      const chatId = `older-projection-${expectVisible ? "visible" : "hidden"}`;
      let resolveOlder!: (response: Response) => void;
      let olderReturned = false;
      const commits: Array<{ loading: boolean; olderVisible: boolean }> = [];
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (!url.includes(`websocket%3A${chatId}/webui-thread`)) {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        if (url.includes("before=")) {
          return new Promise<Response>((resolve) => { resolveOlder = resolve; });
        }
        return httpJson({
          ...transcriptFromSimpleMessages([{ role: "user", content: "current question", turnId: "current-turn" }]),
          has_pending_tool_calls: expectVisible,
          active_turn_id: expectVisible ? "current-turn" : null,
          completed_turn_ids: [],
          page: { before_cursor: "older-page", has_more_before: true, user_message_offset: 1 },
        });
      }));
      const capture = () => {
        if (!olderReturned) return;
        commits.push({
          loading: document.querySelector('.thread-history-status[data-state="loading"]') !== null,
          olderVisible: document.body.textContent?.includes("older answer") ?? false,
        });
      };
      const { container } = render(wrap(client, <Profiler id="older-history" onRender={capture}>
        <ThreadShell session={session(chatId)} title="Older projection" onToggleSidebar={() => {}} />
      </Profiler>));
      await screen.findByText("current question");
      const scroller = container.querySelector(".thread-message-viewport") as HTMLElement;
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, value: 2400 },
        clientHeight: { configurable: true, value: 600 },
        scrollTop: { configurable: true, writable: true, value: 0 },
      });
      fireEvent.keyDown(scroller, { key: "Home" });
      await waitFor(() => expect(resolveOlder).toBeTypeOf("function"));
      await screen.findByText("Loading earlier messages");
      if (expectVisible) {
        act(() => client._emitChat(chatId, {
          event: "delta", chat_id: chatId, turn_id: "current-turn", text: "live during pagination",
          turn_seq: 2, stream_id: "pagination-answer",
        }));
        await screen.findByText("live during pagination");
      }
      const olderPayload = rows.length > 0
        ? transcriptFromSimpleMessages(rows)
        : { schemaVersion: 3, projection: "events", events: [], page: { before_cursor: null, has_more_before: false } };
      olderReturned = true;
      await act(async () => {
        resolveOlder(error
          ? new Response("History unavailable", { status: 503 })
          : httpJson({ ...olderPayload, page: { before_cursor: null, has_more_before: false } }));
      });
      if (expectVisible) await screen.findByText("older answer");
      await waitFor(() => expect(container.querySelector('.thread-history-status[data-state="loading"]')).toBeNull());
      expect(commits.length).toBeGreaterThan(0);
      expect(commits.at(-1)?.loading).toBe(false);
      if (expectVisible) {
        expect(commits.some((commit) => !commit.loading && !commit.olderVisible)).toBe(false);
        expect(commits.at(-1)?.olderVisible).toBe(true);
      }
      if (error) {
        expect(container.querySelector('.thread-history-status[data-state="error"]')).toBeInTheDocument();
        expect(container.querySelector(".thread-history-slot")).toBeInTheDocument();
      } else {
        expect(container.querySelector(".thread-history-slot")).not.toBeInTheDocument();
      }
      await resetThreadSubtest();
    }
  });
});

function publishReconnectCompletion(
  client: ReturnType<typeof makeClient>,
  chatId: string,
  body: WebuiThreadPersistedPayload,
) {
  const generation = client.getRunGeneration(chatId);
  const { completedTurnIds, snapshot } = persistedCanonicalRunState(body);
  expect(client.canReconcileCanonicalCompletion(chatId, generation, completedTurnIds, snapshot)).toBe(true);
  client.threadCache.set(`websocket:${chatId}`, body);
}

function setDocumentVisibility(value: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function restoreDocumentVisibility(
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) {
    Object.defineProperty(document, "visibilityState", descriptor);
  } else {
    Reflect.deleteProperty(document, "visibilityState");
  }
}

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("handles 304 cached completions, externally published completion races, and mount-during-reconnect refreshes", async () => {
    {
      const client = makeClient();
      const chatId = "reconnect-not-modified";
      const turnId = "turn-cached-completion";
      let historyCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (!String(input).includes(`websocket%3A${chatId}/webui-thread`)) return { ok: false, status: 404, json: async () => ({}) };
        historyCalls += 1;
        if (historyCalls > 1) return { ok: false, status: 304 };
        return httpJson({ ...streamedThreadPayload(chatId, [{ role: "user", content: "question", turnId }]), has_pending_tool_calls: true });
      }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Cached completion" onToggleSidebar={() => {}} />));
      await screen.findByText("question");
      act(() => {
        client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: turnId, status: "running", started_at: 1_700 });
        client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: turnId, turn_seq: 2, stream_id: "cached-answer", text: "cached prefix" });
      });
      await screen.findByText("cached prefix");
      act(() => client._emitStatus("reconnecting"));
      act(() => publishReconnectCompletion(client, chatId, {
        ...streamedThreadPayload(chatId, [
          { role: "user", content: "question", turnId },
          { role: "assistant", content: "full cached answer", turnId, streamId: "cached-answer" },
        ], [turnId]),
        revision: "completed-revision", has_pending_tool_calls: false,
      }));
      expect(client.reconcileCanonicalCompletion).toHaveBeenCalledTimes(1);
      act(() => client._emitStatus("open"));
      await screen.findByText("full cached answer");
      expect(historyCalls).toBe(2);
      expect(screen.queryByText("cached prefix")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const chatId = "published-completion-race";
      const turnId = "published-completed-turn";
      let historyCalls = 0;
      let finishOlderRead!: (response: ReturnType<typeof httpJson>) => void;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (!String(input).includes(`websocket%3A${chatId}/webui-thread`)) return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
        historyCalls += 1;
        if (historyCalls === 1) return Promise.resolve(httpJson({
          ...streamedThreadPayload(chatId, [{ role: "user", content: "question", turnId }]), has_pending_tool_calls: true,
        }));
        return new Promise<ReturnType<typeof httpJson>>((resolve) => { finishOlderRead = resolve; });
      }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Published completion" onToggleSidebar={() => {}} />));
      await screen.findByText("question");
      act(() => {
        client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: turnId, status: "running", started_at: 1_700 });
        client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: turnId, turn_seq: 2, stream_id: "published-answer", text: "old active prefix" });
      });
      await screen.findByText("old active prefix");
      act(() => client._emitStatus("reconnecting"));
      act(() => client._emitStatus("open"));
      await waitFor(() => expect(historyCalls).toBe(2));
      const completed = {
        ...streamedThreadPayload(chatId, [
          { role: "user", content: "question", turnId },
          { role: "assistant", content: "externally published final answer", turnId, streamId: "published-answer" },
        ], [turnId]),
        revision: "completed-revision", has_pending_tool_calls: false,
      };
      act(() => publishReconnectCompletion(client, chatId, completed));
      expect(client.reconcileCanonicalCompletion).toHaveBeenCalledTimes(1);
      await screen.findByText("externally published final answer");
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      await act(async () => finishOlderRead(httpJson({
        ...streamedThreadPayload(chatId, [{ role: "user", content: "question", turnId }]),
        revision: "older-active-revision", has_pending_tool_calls: true, active_turn_id: turnId, completed_turn_ids: [],
      })));
      expect(screen.getByText("externally published final answer")).toBeInTheDocument();
      expect(screen.queryByText("old active prefix")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      expect(client.threadCache.get(`websocket:${chatId}`)).toBe(completed);
      expect(client.reconcileCanonicalCompletion).toHaveBeenCalledTimes(1);
      await resetThreadSubtest();
    }

    const client = makeClient();
    client._emitStatus("reconnecting");
    let historyCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Amount-during-reconnect/webui-thread")) {
        historyCalls += 1;
        return httpJson(transcriptFromSimpleMessages(historyCalls === 1
          ? [{ role: "user", content: "question before reconnect" }]
          : [
              { role: "user", content: "question before reconnect" },
              { role: "assistant", content: "answer completed before open" },
            ]));
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(client, <ThreadShell session={session("mount-during-reconnect")} title="Mount during reconnect" onToggleSidebar={() => {}} />));
    await waitFor(() => expect(screen.getByText("question before reconnect")).toBeInTheDocument());
    expect(historyCalls).toBe(1);
    act(() => client._emitStatus("open"));
    await waitFor(() => expect(historyCalls).toBe(2));
    await waitFor(() => expect(screen.getByText("answer completed before open")).toBeInTheDocument());
  });

  it("converges resumed active runs before and after first delta and keeps active-run timing across guidance", async () => {
    {
      const client = makeClient();
      let historyCalls = 0;
      const turnId = "turn-resume-before-delta";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Abefore-delta-chat/webui-thread")) {
          historyCalls += 1;
          const transcript = streamedThreadPayload("before-delta-chat",
            historyCalls === 1
              ? [{ role: "user", content: "question", turnId }]
              : [
                  { role: "user", content: "question", turnId },
                  {
                    role: "assistant", turnId, streamId: "before-delta-answer",
                    content: historyCalls === 2 ? "missed prefix" : "missed prefix resumed suffix",
                    endSeq: historyCalls === 2 ? 3 : 5,
                    mergeNext: historyCalls === 2,
                  },
                ],
            historyCalls < 3 ? [] : [turnId],
          );
          return httpJson({
            ...transcript,
            has_pending_tool_calls: historyCalls < 3,
            active_turn_id: historyCalls < 3 ? turnId : null,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("before-delta-chat")} title="Before delta chat" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("question")).toBeInTheDocument());
      act(() => {
        client._emitChat("before-delta-chat", {
          event: "goal_status", chat_id: "before-delta-chat", status: "running", started_at: 1_700, turn_id: turnId,
        });
      });
      const input = screen.getByRole("textbox", { name: "Message input" });
      fireEvent.change(input, { target: { value: "queued guidance" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(client.sendMessage).not.toHaveBeenCalled();
      act(() => client._emitStatus("reconnecting"));
      act(() => client._emitStatus("open"));
      await waitFor(() => expect(historyCalls).toBe(2));
      await screen.findByText("missed prefix");
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      expect(client.sendMessage).not.toHaveBeenCalled();
      act(() => {
        client._emitChat("before-delta-chat", {
          event: "delta", chat_id: "before-delta-chat", text: " resumed suffix",
          turn_id: turnId, turn_seq: 4, stream_id: "before-delta-answer",
        });
      });
      await screen.findByText("missed prefix resumed suffix");
      expect(screen.queryByText("missed prefix")).not.toBeInTheDocument();
      expect(screen.queryByText("resumed suffix")).not.toBeInTheDocument();
      expect(client.sendMessage).not.toHaveBeenCalled();
      act(() => client._emitStatus("reconnecting"));
      act(() => client._emitStatus("open"));
      await waitFor(() => expect(historyCalls).toBe(3));
      await waitFor(() => expect(screen.getByText("missed prefix resumed suffix")).toBeInTheDocument());
      expect(screen.queryByText("resumed suffix")).not.toBeInTheDocument();
      await waitFor(() => expectSendMessageWithTurn(client, "before-delta-chat", "queued guidance"));
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      let historyCalls = 0;
      const turnId = "turn-active-resume";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Aactive-resume-chat/webui-thread")) {
          historyCalls += 1;
          const transcript = streamedThreadPayload("active-resume-chat",
            historyCalls === 1
              ? [{ role: "user", content: "question", turnId }]
              : [
                  { role: "user", content: "question", turnId },
                  {
                    role: "assistant", turnId, streamId: "active-resume-answer",
                    content: historyCalls === 2 ? "partial answer missed" : "partial answer missed resumed",
                    endSeq: historyCalls === 2 ? 4 : 6,
                    mergeNext: historyCalls === 2,
                  },
                ],
            historyCalls < 3 ? [] : [turnId],
          );
          return httpJson({
            ...transcript,
            has_pending_tool_calls: historyCalls < 3,
            active_turn_id: historyCalls < 3 ? turnId : null,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("active-resume-chat")} title="Active resume chat" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("question")).toBeInTheDocument());
      act(() => {
        client._emitChat("active-resume-chat", {
          event: "goal_status", chat_id: "active-resume-chat", status: "running", started_at: 1_700, turn_id: turnId,
        });
        client._emitChat("active-resume-chat", {
          event: "delta", chat_id: "active-resume-chat", text: "partial answer",
          turn_id: turnId, turn_seq: 2, stream_id: "active-resume-answer",
        });
      });
      await waitFor(() => expect(screen.getByText("partial answer")).toBeInTheDocument());
      const input = screen.getByRole("textbox", { name: "Message input" });
      fireEvent.change(input, { target: { value: "queued guidance" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(screen.getByText("queued guidance")).toBeInTheDocument();
      expect(client.sendMessage).not.toHaveBeenCalled();
      act(() => client._emitStatus("reconnecting"));
      expect(client.sendMessage).not.toHaveBeenCalled();
      act(() => client._emitStatus("open"));
      await waitFor(() => expect(historyCalls).toBe(2));
      await screen.findByText("partial answer missed");
      expect(client.sendMessage).not.toHaveBeenCalled();
      act(() => {
        client._emitChat("active-resume-chat", {
          event: "delta", chat_id: "active-resume-chat", text: " resumed",
          turn_id: turnId, turn_seq: 5, stream_id: "active-resume-answer",
        });
      });
      await waitFor(() => expect(screen.getByText("partial answer missed resumed")).toBeInTheDocument());
      expect(screen.queryByText(" resumed")).not.toBeInTheDocument();
      expect(client.sendMessage).not.toHaveBeenCalled();
      act(() => client._emitStatus("reconnecting"));
      expect(client.sendMessage).not.toHaveBeenCalled();
      act(() => client._emitStatus("open"));
      await waitFor(() => expect(historyCalls).toBe(3));
      await waitFor(() => expect(screen.getByText("partial answer missed resumed")).toBeInTheDocument());
      expect(screen.queryByText("partial answer resumed")).not.toBeInTheDocument();
      await waitFor(() => expectSendMessageWithTurn(client, "active-resume-chat", "queued guidance"));
      await resetThreadSubtest();
    }

    const client = makeClient();
    const turnId = "turn-active-timing";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Atiming-chat/webui-thread")) {
        return httpJson(transcriptFromSimpleMessages([{ role: "user", content: "research this", turnId }]));
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(client, <ThreadShell session={session("timing-chat")} title="Timing chat" onToggleSidebar={() => {}} />));
    await waitFor(() => expect(screen.getByText("research this")).toBeInTheDocument());
    act(() => {
      client._emitChat("timing-chat", {
        event: "goal_status", chat_id: "timing-chat", status: "running",
        started_at: Date.now() / 1000 - 215, turn_id: turnId,
      });
      client._emitChat("timing-chat", {
        event: "message", chat_id: "timing-chat", kind: "progress", text: "web_search()", turn_id: turnId,
      });
      client._emitChat("timing-chat", {
        event: "message", chat_id: "timing-chat", text: "Continuing the search.", latency_ms: 1_000, turn_id: turnId,
      });
    });
    await waitFor(() => expect(screen.getByText("Continuing the search.")).toBeInTheDocument());
    const input = screen.getByRole("textbox", { name: "Message input" });
    fireEvent.change(input, { target: { value: "How is it going?" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByText("How is it going?")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /^Searching web / })).toBeInTheDocument();
    expect(screen.queryByText("Worked 1s")).not.toBeInTheDocument();
    expect(screen.queryByRole("status", { name: /^Thinking\b/ })).not.toBeInTheDocument();
  });

  it("handles foreground visibility refreshes for running, idle, failed-hydration threads, and skips turn_end refetches", async () => {
    {
      const client = makeClient();
      let historyCalls = 0;
      const turnId = "turn-visible-chat";
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Avisible-chat/webui-thread")) {
          historyCalls += 1;
          return httpJson({
            ...transcriptFromSimpleMessages(historyCalls === 1
              ? [{ role: "user", content: "question", turnId }]
              : [
                  { role: "user", content: "question", turnId },
                  { role: "assistant", content: "answer completed in background", turnId },
                ]),
            has_pending_tool_calls: historyCalls === 1,
            completed_turn_ids: historyCalls === 1 ? [] : [turnId],
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      try {
        render(wrap(client, <ThreadShell session={session("visible-chat")} title="Visible chat" onToggleSidebar={() => {}} />));
        await waitFor(() => expect(screen.getByText("question")).toBeInTheDocument());
        expect(historyCalls).toBe(1);
        act(() => {
          client._emitChat("visible-chat", {
            event: "goal_status", chat_id: "visible-chat", status: "running", started_at: 6_000, turn_id: turnId,
          });
        });
        act(() => { setDocumentVisibility("hidden"); });
        expect(historyCalls).toBe(1);
        await act(async () => {
          setDocumentVisibility("visible");
          await Promise.resolve();
        });
        await waitFor(() => expect(historyCalls).toBe(2));
        await waitFor(() => expect(screen.getByText("answer completed in background")).toBeInTheDocument());
      } finally {
        restoreDocumentVisibility(visibilityDescriptor);
      }
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      let historyCalls = 0;
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Aidle-visible-chat/webui-thread")) {
          historyCalls += 1;
          return httpJson(transcriptFromSimpleMessages([{ role: "assistant", content: "settled answer" }]));
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      try {
        render(wrap(client, <ThreadShell session={session("idle-visible-chat")} title="Idle visible chat" onToggleSidebar={() => {}} />));
        await waitFor(() => expect(screen.getByText("settled answer")).toBeInTheDocument());
        act(() => document.dispatchEvent(new Event("visibilitychange")));
        act(() => { setDocumentVisibility("hidden"); });
        await act(async () => {
          setDocumentVisibility("visible");
          await Promise.resolve();
        });
        expect(historyCalls).toBe(1);
      } finally {
        restoreDocumentVisibility(visibilityDescriptor);
      }
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      let historyCalls = 0;
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Aretry-visible-chat/webui-thread")) {
          historyCalls += 1;
          if (historyCalls === 1) return { ok: false, status: 500, json: async () => ({}) };
          return httpJson(transcriptFromSimpleMessages([{ role: "assistant", content: "recovered answer" }]));
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      try {
        render(wrap(client, <ThreadShell session={session("retry-visible-chat")} title="Retry visible chat" onToggleSidebar={() => {}} />));
        await waitFor(() => expect(historyCalls).toBe(1));
        act(() => { setDocumentVisibility("hidden"); });
        await act(async () => {
          setDocumentVisibility("visible");
          await Promise.resolve();
        });
        await waitFor(() => expect(historyCalls).toBe(2));
        expect(await screen.findByText("recovered answer")).toBeInTheDocument();
      } finally {
        restoreDocumentVisibility(visibilityDescriptor);
      }
      await resetThreadSubtest();
    }

    const client = makeClient();
    let historyCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Achat-a/webui-thread")) {
        historyCalls += 1;
        return httpJson(transcriptFromSimpleMessages(historyCalls === 1
          ? [{ role: "user", content: "question" }]
          : [
              { role: "user", content: "question" },
              { role: "assistant", content: "canonical markdown answer" },
            ]));
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
    await waitFor(() => expect(screen.getByText("question")).toBeInTheDocument());
    await act(async () => {
      client._emitChat("chat-a", { event: "delta", chat_id: "chat-a", text: "live half-parsed | markdown" });
      client._emitChat("chat-a", { event: "turn_end", chat_id: "chat-a" });
    });
    await waitFor(() => expect(screen.getByText("live half-parsed | markdown")).toBeInTheDocument());
    expect(screen.queryByText("canonical markdown answer")).not.toBeInTheDocument();
    expect(historyCalls).toBe(1);
  });
});

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("uses gateway sandbox launcher notices and links to path editor for bwrap and seatbelt", async () => {
    for (const [backend, browserPlatform, launcher, action] of [
      ["bwrap", "MacIntel", "Bubblewrap (bwrap)", "Configure bwrap path"],
      ["seatbelt", "Linux x86_64", "macOS Seatbelt (sandbox-exec)", "Configure sandbox-exec path"],
    ] as const) {
      const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue(browserPlatform);
      try {
        const client = makeClient();
        const openSettings = vi.fn();
        const settings = modelSettings("test-model", "deepseek");
        settings.advanced.exec_sandbox_status = {
          state: "unavailable", reason: "launcher_missing", launcher: null,
          revision: "gateway-launcher", supported_backend: backend,
        };
        render(wrap(client, <ThreadShell session={session("sandbox-notice")} title="Sandbox notice"
          onToggleSidebar={() => {}} settingsSnapshot={settings} onOpenSandboxSettings={openSettings}
        />, undefined, "tok", ["webui.sandbox-settings.v1"]));
        const input = await screen.findByRole("textbox");
        fireEvent.change(input, { target: { value: "Keep my draft" } });
        input.focus();
        act(() => {
          client._emitChat("sandbox-notice", { event: "user_message", chat_id: "sandbox-notice",
            turn_id: "sandbox-turn", starts_turn: true, text: "Run a command" });
          client._emitChat("sandbox-notice", { event: "message", chat_id: "sandbox-notice", text: "",
            turn_id: "sandbox-turn", kind: "progress", tool_events: [{
              name: "exec", phase: "error", error_code: "sandbox_launcher_missing", call_id: "sandbox-command",
            }] });
        });
        const banner = (await screen.findByRole("button", { name: action })).closest<HTMLElement>(".toast-card")!;
        expect(banner, backend).toHaveTextContent(launcher);
        expect(input, backend).toHaveFocus();
        fireEvent.click(within(banner).getByRole("button", { name: action }));
        expect(openSettings, backend).toHaveBeenCalledWith("sandbox-launcher");
        expect(input, backend).toHaveValue("Keep my draft");
      } finally {
        platform.mockRestore();
      }
      await resetThreadSubtest();
    }
  });

  it("surfaces uncorrelated size errors, preset action toasts for image failures, and localized delivery failures", async () => {
    {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await act(async () => {});
      await act(async () => { client._emitError({ kind: "message_too_big" }); });
      const banner = await screen.findByRole("alert");
      expect(banner).toHaveTextContent("Message too large");
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      await waitFor(() => { expect(screen.queryByRole("alert")).not.toBeInTheDocument(); });
      await resetThreadSubtest();
    }

    for (const [errorKind, toastTitle] of [
      ["unsupported_image", "Image input is off for this preset"],
      ["image_request_rejected", "The model rejected the image request"],
    ] as const) {
      const chatId = "chat-image-failure";
      const client = makeClient();
      const inspectPreset = vi.fn();
      render(wrap(client, <ToastProvider>
        <ThreadShell
          session={{ ...session(chatId), modelPreset: "test-vision" }}
          title="Chat image failure" composerActive={false}
          onToggleSidebar={() => {}} onInspectImagePreset={inspectPreset}
        />
      </ToastProvider>));
      await act(async () => {});
      act(() => client._emitChat(chatId, {
        event: "turn_end", chat_id: chatId, turn_id: "image-turn",
        outcome: "failed", failure_kind: "model", failure_error_kind: errorKind,
      }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      act(() => client._emitChat(chatId, {
        event: "recovery_state", chat_id: chatId, recovery_id: "image-attempt",
        status: "recovered", reason: "input_rejected", failure_error_kind: errorKind,
      }));
      const toast = await screen.findByRole("alert");
      expect(document.querySelector(".thread-viewport [data-toast-anchor=thread]")).not.toBeNull();
      expect(toast.closest('body > [data-toast-viewport="thread"] [data-toast-tone="error"]')).not.toBeNull();
      expect(toast).toHaveTextContent(toastTitle);
      expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "View preset" }));
      expect(inspectPreset).toHaveBeenCalledOnce();
      expect(inspectPreset).toHaveBeenCalledWith("test-vision");
      await resetThreadSubtest();
    }

    await i18n.changeLanguage("zh-CN");
    const client = makeClient();
    const chatId = "delivery-failure";
    const onTurnEnd = vi.fn();
    render(wrap(client, <ThreadShell session={session(chatId)} title="Failures" onToggleSidebar={() => {}} onTurnEnd={onTurnEnd} />));
    await act(async () => {});
    act(() => client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: "current", status: "running", started_at: 1234 }));
    const before = client.getRunState(chatId);
    expect(before.active).toBe(true);
    act(() => client._emitChat(chatId, { event: "turn_failure_notice", chat_id: chatId, failure_kind: "internal" }));
    expect(screen.getByText("请求因内部错误未能完成")).toBeVisible();
    expect(client.getRunState(chatId)).toEqual(before);
    expect(onTurnEnd).not.toHaveBeenCalled();
    act(() => client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: "current", outcome: "failed", failure_kind: "tool" }));
    expect(screen.getByText("工具执行失败")).toBeVisible();
    expect(client.getRunState(chatId).active).toBe(false);
    expect(onTurnEnd).toHaveBeenCalledOnce();
  });

  it("shows one scoped model notice for live failure and attached recovery", async () => {
    for (const [errorKind, message] of [
      ["context_window_exceeded", "This request exceeds the model's context window. Shorten your input or start a new session with /new."],
      ["empty_final_response", "No final reply from the model"],
      ["empty_final_response_length", "Output limit reached before the final reply"],
    ] as const) {
      const client = { ...makeClient(), requestMutation: vi.fn().mockResolvedValue({}) };
      const chatId = "empty-final";
      const scene = (id: string) => wrap(client,
        <ThreadShell session={session(id)} title={id} composerActive={false} onToggleSidebar={() => {}} />);
      const { rerender } = render(scene(chatId));
      await act(async () => {});
      act(() => client._emitChat(chatId, {
        event: "turn_end", chat_id: chatId, turn_id: "turn", turn_seq: 2,
        outcome: "failed", failure_kind: "model", failure_error_kind: errorKind,
      }));
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
      const recovery = { recovery_id: "recovery", status: "awaiting_user" as const, reason: "model_request_failed", failure_error_kind: errorKind };
      act(() => client._emitChat(chatId, { event: "recovery_state", chat_id: chatId, ...recovery }));
      expect(document.querySelector(".thread-viewport [data-toast-anchor=thread]")).not.toBeNull();
      expect(screen.getByText(message).closest("body > [data-toast-viewport=thread]")).not.toBeNull();
      expect(screen.getByText(message).closest(".toast-card")).toHaveAttribute("data-toast-timed", "false");
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
      await act(async () => rerender(scene("another-chat")));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await act(async () => rerender(scene(chatId)));
      act(() => client._emitChat(chatId, { event: "attached", chat_id: chatId, recovery_state: recovery }));
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      const action = errorKind === "empty_final_response" ? "dismiss" : "continue";
      fireEvent.click(screen.getByRole("button", { name: action === "dismiss" ? "Dismiss" : "Continue" }));
      expect(client.requestMutation).toHaveBeenCalledWith(`recovery.${action}`, { chat_id: chatId, recovery_id: "recovery" });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }
  });

  it("keeps one terminal model failure visible until the next user action with or without recovery", async () => {
    for (const recoverable of [false, true]) {
      const client = makeClient();
      await act(async () => { await i18n.changeLanguage("zh-CN"); });
      render(wrap(client, <ThreadShell session={session("chat-model-failure")} title="Chat model failure" onToggleSidebar={() => {}} />));
      await act(async () => {});
      act(() => {
        client._emitChat("chat-model-failure", {
          event: "turn_end", chat_id: "chat-model-failure", turn_id: "turn-model-failure",
          outcome: "failed", failure_kind: "model", failure_error_kind: "connection",
          failure_attempts: 4, failure_message: "Unlocalized server failure",
        });
      });
      const banner = await screen.findByRole("alert");
      expect(banner).toHaveTextContent("模型连接异常");
      expect(banner).toHaveTextContent("已尝试 4 次，仍未成功。可稍后继续或切换模型。");
      expect(banner).not.toHaveTextContent("Unlocalized server failure");
      if (recoverable) {
        act(() => {
          client._emitChat("chat-model-failure", {
            event: "recovery_state", chat_id: "chat-model-failure", recovery_id: "model-recovery",
            status: "awaiting_user", reason: "model_request_failed", failure_error_kind: "connection",
          });
        });
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(screen.getByRole("alert")).toHaveTextContent("模型连接异常");
        expect(screen.getByRole("button", { name: "继续" })).toBeEnabled();
      }
      fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: "try again" } });
      fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
      if (recoverable) {
        act(() => {
          client._emitChat("chat-model-failure", {
            event: "recovery_state", chat_id: "chat-model-failure", recovery_id: "model-recovery",
            status: "recovered", reason: "superseded",
          });
        });
      }
      await waitFor(() => { expect(screen.queryByRole("alert")).not.toBeInTheDocument(); });
      expect(screen.getByRole("button", { name: "停止响应" })).toBeInTheDocument();
      const nextTurnId = client.getRunTurnId("chat-model-failure")!;
      act(() => {
        client._emitChat("chat-model-failure", {
          event: "goal_status", chat_id: "chat-model-failure", turn_id: nextTurnId,
          status: "running", started_at: 1_700_000_000,
        });
        client._emitChat("chat-model-failure", {
          event: "delta", chat_id: "chat-model-failure", turn_id: nextTurnId, text: "New request is running",
        });
      });
      expect(await screen.findByText("New request is running")).toBeVisible();
      expect(client.getRunState("chat-model-failure")).toMatchObject({ active: true, startedAt: 1_700_000_000 });
      act(() => client._emitChat("chat-model-failure", { event: "turn_end", chat_id: "chat-model-failure", turn_id: nextTurnId }));
      expect(screen.queryByRole("button", { name: "停止响应" })).not.toBeInTheDocument();
      await resetThreadSubtest();
    }
  });

  it("handles temporary-chat rejected commands, inline rejected message tooltips, and clears stream error banners on chat switch", async () => {
    {
      const client = makeClient();
      const chatId = "temp-help";
      render(wrap(client, <ThreadShell session={session(chatId)} temporary title="Temporary chat" onToggleSidebar={() => {}} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/help" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expectSendMessageWithTurn(client, chatId, "/help");
      act(() => client._emitChat(chatId, {
        event: "error", chat_id: chatId, turn_id: client.sendMessage.mock.calls[0][3]?.turnId,
        detail: "temporary_chat_command_rejected",
      }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Temporary chats support only /model and /stop. Use a regular chat for other commands.");
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      client.sendMessage.mockImplementationOnce((chatId, _content, _media, options) => {
        client._emitError({ kind: "message_too_big", chatId, turnId: options?.turnId });
        return false;
      });
      render(wrap(client, <ThreadShell session={session("chat-inline-error")} title="Chat inline error" onToggleSidebar={() => {}} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "oversized payload" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(client.sendMessage).toHaveBeenCalledTimes(1));
      expect(screen.getByLabelText("Message input")).toHaveValue("oversized payload");
      expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
      const status = screen.getByRole("button", { name: "Not sent: Message too large" });
      expect(screen.getByRole("alert")).toHaveClass("sr-only");
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      focusWithTab(status);
      expect(await screen.findByRole("tooltip")).toHaveTextContent(
        "The server rejected your last message because it exceeded the size limit.",
      );
      await resetThreadSubtest();
    }

    const client = makeClient();
    const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
    await act(async () => {});
    await act(async () => { client._emitError({ kind: "message_too_big" }); });
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await act(async () => {
      rerender(wrap(client, <ThreadShell session={session("chat-b")} title="Chat chat-b" onToggleSidebar={() => {}} />));
    });
    await waitFor(() => { expect(screen.queryByRole("alert")).not.toBeInTheDocument(); });
  });

  it("locks saved topics by projectLocked, keeps running controls on resumed tasks, and allows new turns after terminal recovery states", async () => {
    for (const projectLocked of [true, undefined]) {
      const client = makeClient();
      const scope = { project_path: "/srv/alpha", project_name: "alpha", access_mode: "restricted" as const };
      const props = {
        title: "Project chat", onToggleSidebar: () => {}, workspaceScope: scope,
        workspaceDefaultScope: scope, workspaceControls: { can_change_project: true },
        onWorkspaceScopeChange: vi.fn(),
      };
      const { rerender } = render(wrap(client, <ThreadShell {...props} session={{ ...session("project-chat"), projectLocked: false }} />));
      expect(await screen.findByRole("button", { name: "Switch directory" })).toBeEnabled();
      expect(screen.getByTestId("thread-header")).not.toHaveTextContent("alpha");
      rerender(wrap(client, <ThreadShell {...props} session={{ ...session("project-chat"), projectLocked }} />));
      expect(screen.queryByRole("button", { name: "Switch directory" })).not.toBeInTheDocument();
      expect(screen.getByTestId("thread-header")).not.toHaveTextContent("alpha");
      expect(screen.getByRole("button", { name: "Workspace access mode: Workspace only" })).toBeEnabled();
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("resuming-chat")} title="Resuming chat" onToggleSidebar={() => {}} />));
      await screen.findByLabelText("Message input");
      act(() => {
        client._emitChat("resuming-chat", {
          event: "attached", chat_id: "resuming-chat",
          recovery_state: { recovery_id: "recovery-1", status: "resuming" },
        });
      });
      expect(screen.queryByText("Restoring interrupted task…")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
      expect(client.sendMessage).toHaveBeenCalledWith("resuming-chat", "/stop");
      await resetThreadSubtest();
    }

    for (const status of ["awaiting_user", "failed", "recovered"] as const) {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("recovered-chat")} title="Recovered chat" onToggleSidebar={() => {}} />));
      const input = await screen.findByLabelText("Message input");
      act(() => {
        client._emitChat("recovered-chat", {
          event: "recovery_state", chat_id: "recovered-chat", recovery_id: "recovery-1", status,
        });
      });
      fireEvent.change(input, { target: { value: "start the next task" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(client.sendMessage).toHaveBeenCalledOnce();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      await resetThreadSubtest();
    }
  });

  it("restores active SandboxNotice once recovery_state settles past awaiting_user", async () => {
    const client = makeClient();
    const openSettings = vi.fn();
    const settings = modelSettings("test-model", "deepseek");
    settings.advanced.exec_sandbox_status = {
      state: "unavailable",
      reason: "launcher_missing",
      launcher: null,
      revision: "gateway-launcher",
      supported_backend: "bwrap",
    };
    render(wrap(
      client,
      <ThreadShell
        session={session("sandbox-recovery")}
        title="Sandbox recovery"
        onToggleSidebar={() => {}}
        settingsSnapshot={settings}
        onOpenSandboxSettings={openSettings}
      />,
      undefined,
      "tok",
      ["webui.sandbox-settings.v1"],
    ));
    await screen.findByLabelText("Message input");
    act(() => {
      client._emitChat("sandbox-recovery", {
        event: "user_message", chat_id: "sandbox-recovery", turn_id: "t1", starts_turn: true, text: "Run command",
      });
      client._emitChat("sandbox-recovery", {
        event: "message", chat_id: "sandbox-recovery", text: "", turn_id: "t1", kind: "progress",
        tool_events: [{ name: "exec", phase: "error", error_code: "sandbox_launcher_missing", call_id: "c1" }],
      });
    });
    expect(await screen.findByRole("button", { name: "Configure bwrap path" })).toBeInTheDocument();

    act(() => {
      client._emitChat("sandbox-recovery", {
        event: "recovery_state", chat_id: "sandbox-recovery", recovery_id: "rec-1", status: "awaiting_user",
      });
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Configure bwrap path" })).not.toBeInTheDocument());

    act(() => {
      client._emitChat("sandbox-recovery", {
        event: "recovery_state", chat_id: "sandbox-recovery", recovery_id: "rec-1", status: "recovered",
      });
    });
    expect(await screen.findByRole("button", { name: "Configure bwrap path" })).toBeInTheDocument();
  });
});
