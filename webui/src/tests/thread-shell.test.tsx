import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ThreadVisibilityContext } from "@/hooks/useThreadVisibility";
import { ThreadShell } from "@/components/thread/ThreadShell";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import {
  makeClient,
  wrap,
  expectSendMessageWithTurn,
  session,
  resetThreadSubtest,
  setupThreadShell,
} from "./thread-shell-fixtures";
import {
  transcriptFromSimpleMessages,
  streamedThreadPayload,
  httpJson,
  type StreamedFixtureRow,
} from "./thread-shell-payloads";

function setDocumentVisibility(value: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("confirms only a loaded rendered cursor in a foreground visible pane at the live tail", async () => {
    const client = makeClient();
    const readState = { generation: "g", latest: 8, read: 0 };
    const body = { ...transcriptFromSimpleMessages([{ role: "assistant", content: "Loaded result" }]),
      read_state: readState, read_cursor: 3 };
    const fetch = vi.fn(async (input: RequestInfo | URL) => String(input).includes("/webui-thread")
      ? httpJson(body) : new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    setDocumentVisibility("hidden");
    const shell = (visible: boolean) => wrap(client, <ThreadVisibilityContext.Provider value={visible}>
      <ThreadShell session={{ ...session("read"), readState }} title="Read" onToggleSidebar={() => {}} />
    </ThreadVisibilityContext.Provider>);
    const view = render(shell(false));
    try {
      await screen.findByText("Loaded result");
      const scroller = screen.getByTestId("thread-message-region");
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, value: 1200 }, clientHeight: { configurable: true, value: 400 },
        scrollTop: { configurable: true, writable: true, value: 800 },
      });
      fireEvent.scroll(scroller);
      expect(client.markRead).not.toHaveBeenCalled();
      act(() => setDocumentVisibility("visible"));
      expect(client.markRead).not.toHaveBeenCalled();
      act(() => { scroller.scrollTop = 0; fireEvent.wheel(scroller, { deltaY: -200 }); fireEvent.scroll(scroller); });
      view.rerender(shell(true));
      expect(client.markRead).not.toHaveBeenCalled();
      const bodyReads = fetch.mock.calls.filter(([url]) => String(url).includes("/webui-thread")).length;
      act(() => { scroller.scrollTop = 800; fireEvent.scroll(scroller); });
      expect(client.markRead).toHaveBeenLastCalledWith("websocket:read", "g", 3);
      expect(fetch.mock.calls.filter(([url]) => String(url).includes("/webui-thread"))).toHaveLength(bodyReads);
    } finally {
      view.unmount();
      if (visibility) Object.defineProperty(document, "visibilityState", visibility);
      else Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it.each([undefined, 0])("does not confirm a live incomplete/missing cursor (%s), then confirms a rendered completion", async (cursor) => {
    const client = makeClient();
    const readState = { generation: "g", latest: 9, read: 0 };
    const body = { ...transcriptFromSimpleMessages([{ role: "assistant", content: "Earlier body" }]),
      read_state: readState, read_cursor: 0 };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).includes("/webui-thread")
      ? httpJson(body) : new Response(null, { status: 404 })));
    const view = render(wrap(client, <ThreadShell session={{ ...session("live-read"), readState }}
      title="Read" onToggleSidebar={() => {}} />));
    await screen.findByText("Earlier body");
    const scroller = screen.getByTestId("thread-message-region");
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 400 }, clientHeight: { configurable: true, value: 400 },
    });
    act(() => {
      client._emitChat("live-read", { event: "user_message", chat_id: "live-read", turn_id: "first", starts_turn: true, text: "First request" });
      client._emitChat("live-read", { event: "stream_end", chat_id: "live-read", turn_id: "first", turn_seq: 2, text: "Incomplete result" });
      client._emitChat("live-read", { event: "turn_end", chat_id: "live-read", turn_id: "first", turn_seq: 3,
        read_state: readState, ...(cursor === undefined ? {} : { read_cursor: cursor }) });
    });
    await screen.findByText("Incomplete result");
    fireEvent.scroll(scroller);
    expect(client.markRead).not.toHaveBeenCalled();
    act(() => {
      client._emitChat("live-read", { event: "user_message", chat_id: "live-read", turn_id: "second", starts_turn: true, text: "Second request" });
      client._emitChat("live-read", { event: "stream_end", chat_id: "live-read", turn_id: "second", turn_seq: 2, text: "Rendered completion" });
      client._emitChat("live-read", { event: "turn_end", chat_id: "live-read", turn_id: "second", turn_seq: 3,
        read_state: readState, read_cursor: 4 });
    });
    await screen.findByText("Rendered completion");
    expect(client.markRead).toHaveBeenLastCalledWith("websocket:live-read", "g", 4);
    view.unmount();
  });

  it("keeps closed answer segments in order across callbacks and cached returns", async () => {
    for (const path of ["callback", "cached return"] as const) {
      const client = makeClient();
      const messageCache = new ThreadMessageCache(() => false);
      const chatId = "answer-order";
      const turnId = "answer-order-turn";
      const source = { provider: "fixture", model: "fixture", preset: "fixture" };
      const shell = (id: string, onTurnEnd = () => {}) => wrap(client, <ThreadShell
        session={session(id)} title="Answer order" messageCache={messageCache}
        onToggleSidebar={() => {}} onTurnEnd={onTurnEnd} />);
      const view = render(shell(chatId));
      act(() => {
        client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: turnId, status: "running", started_at: 100 });
        client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: turnId, stream_id: "first", turn_seq: 1, text: "Earlier answer" });
        client._emitChat(chatId, { event: "stream_end", chat_id: chatId, turn_id: turnId, stream_id: "first", turn_seq: 2, resuming: true, response_sources: [source] });
        client._emitChat(chatId, { event: "message", chat_id: chatId, turn_id: turnId, turn_seq: 3, kind: "tool_hint", text: "read_file(earlier)" });
        client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: turnId, stream_id: "second", turn_seq: 4, text: "Later answer" });
        client._emitChat(chatId, { event: "stream_end", chat_id: chatId, turn_id: turnId, stream_id: "second", turn_seq: 5, resuming: true, response_sources: [source] });
        client._emitChat(chatId, { event: "message", chat_id: chatId, turn_id: turnId, turn_seq: 6, kind: "tool_hint", text: "read_file(later)" });
      });
      await screen.findByText("Later answer");
      if (path === "cached return") {
        view.rerender(shell("other-chat"));
        expect(screen.queryByText("Earlier answer")).not.toBeInTheDocument();
      }
      view.rerender(shell(chatId));
      await screen.findByText("Earlier answer");
      act(() => {
        client._emitChat(chatId, { event: "stream_end", chat_id: chatId, turn_id: turnId, stream_id: "empty-one", turn_seq: 7, resuming: true, response_sources: [source] });
        client._emitChat(chatId, { event: "stream_end", chat_id: chatId, turn_id: turnId, stream_id: "empty-two", turn_seq: 8, resuming: true, response_sources: [source] });
      });
      const earlier = screen.getByText("Earlier answer");
      const later = screen.getByText("Later answer");
      expect(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING, path).toBeTruthy();
      expect(screen.getByRole("button", { name: "Stop response" }), path).toBeInTheDocument();
      await resetThreadSubtest();
    }
  });

  it("sends merged queued follow-ups before refresh resolves and handles temporary queued follow-ups once", async () => {
    for (const pendingTools of [false, true]) {
      const client = makeClient();
      const chatId = "queued-live-completion";
      const owner = "queued-owner";
      const initialHistory = httpJson({
        ...transcriptFromSimpleMessages([{ role: "user", content: "Initial question", turnId: owner }]),
        has_pending_tool_calls: pendingTools,
        active_turn_id: owner,
        completed_turn_ids: [],
      });
      vi.mocked(fetch).mockImplementation(async (input) => (
        String(input).includes("/webui-thread") ? initialHistory.clone() : { ok: false, status: 404, json: async () => ({}) }
      ) as Response);
      render(wrap(client, <ThreadShell session={session(chatId)} title="Queued chat" onToggleSidebar={() => {}} />));
      await screen.findByText("Initial question");
      act(() => client._emitChat(chatId, {
        event: "goal_status", chat_id: chatId, turn_id: owner, status: "running", started_at: 1_000,
      }));
      const input = screen.getByLabelText("Message input");
      for (const text of ["first persisted follow-up", "second persisted follow-up"]) {
        fireEvent.change(input, { target: { value: text } });
        fireEvent.keyDown(input, { key: "Enter" });
      }
      let finishRefresh!: (response: Response) => void;
      const refresh = new Promise<Response>((resolve) => { finishRefresh = resolve; });
      let refreshStarted = false;
      vi.mocked(fetch).mockImplementation(async (input) => {
        if (String(input).includes("/webui-thread")) {
          refreshStarted = true;
          return refresh;
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      });
      act(() => client._emitSessionUpdate(chatId, "thread"));
      await waitFor(() => expect(refreshStarted, String(pendingTools)).toBe(true));
      try {
        act(() => client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: owner }));
        await waitFor(() => expectSendMessageWithTurn(client, chatId, "first persisted follow-up\nsecond persisted follow-up"));
        expect(screen.queryByRole("group", { name: "Waiting to send" }), String(pendingTools)).not.toBeInTheDocument();
        expect(client.sendMessage, String(pendingTools)).toHaveBeenCalledTimes(1);
        const nextTurnId = client.sendMessage.mock.calls[0][3]!.turnId!;
        act(() => client._emitChat(chatId, {
          event: "goal_status", chat_id: chatId, turn_id: nextTurnId, status: "running", started_at: 2_000,
        }));
        expect(client.sendMessage, String(pendingTools)).toHaveBeenCalledTimes(1);
        act(() => client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: nextTurnId }));
        expect(client.sendMessage, String(pendingTools)).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => { finishRefresh(initialHistory.clone()); });
      }
      await resetThreadSubtest();
    }

    const client = makeClient();
    const chatId = "temporary-queued-follow-ups";
    render(wrap(client, <ThreadShell session={session(chatId)} title="Temporary chat" temporary
      temporaryChatIds={[chatId]} onToggleSidebar={() => {}} />));
    act(() => client._emitChat(chatId, {
      event: "goal_status", chat_id: chatId, turn_id: "temporary-owner", status: "running", started_at: 1_000,
    }));
    const input = screen.getByLabelText("Message input");
    for (const text of ["first temporary follow-up", "second temporary follow-up"]) {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    expect(client.sendMessage).not.toHaveBeenCalled();
    act(() => client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: "temporary-owner" }));
    await waitFor(() => expectSendMessageWithTurn(client, chatId, "first temporary follow-up\nsecond temporary follow-up"));
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    const nextTurnId = client.sendMessage.mock.calls[0][3]!.turnId!;
    act(() => client._emitChat(chatId, {
      event: "goal_status", chat_id: chatId, turn_id: nextTurnId, status: "running", started_at: 2_000,
    }));
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    act(() => client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: nextTurnId }));
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/webui-thread"))).toBe(false);
    expect(window.localStorage.getItem(`nanobot.webui.composerQueuedGuidance.v1:${chatId}`)).toBeNull();
  });

  it("preserves completed content across newer runs, inactive outages, and in-flight run starts", async () => {
    {
      const client = makeClient();
      const chatId = "layout-recheck";
      const turnId = "turn-layout-recheck";
      const newerTurnId = "newer-layout-turn";
      let historyCalls = 0;
      let finishRefresh!: (response: Response) => void;
      const completedBody = (includeNewer: boolean) => {
        const rows: StreamedFixtureRow[] = [
          { role: "user", content: "layout question", turnId },
          { role: "assistant", content: "layout canonical answer", turnId, streamId: "layout-answer" },
        ];
        if (includeNewer) rows.push(
          { role: "user", content: "newer layout question", turnId: newerTurnId },
          { role: "assistant", content: "newer layout complete", turnId: newerTurnId, streamId: "newer-layout-answer" },
        );
        return {
          ...streamedThreadPayload(chatId, rows, includeNewer ? [turnId, newerTurnId] : [turnId]),
          has_pending_tool_calls: false,
        };
      };
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (!String(input).includes(`websocket%3A${chatId}/webui-thread`)) {
          return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
        }
        historyCalls += 1;
        if (historyCalls === 1) return Promise.resolve(httpJson({
          ...streamedThreadPayload(chatId, [{ role: "user", content: "layout question", turnId }]),
          has_pending_tool_calls: true,
        }));
        if (historyCalls === 2) return new Promise<Response>((resolve) => { finishRefresh = resolve; });
        return Promise.resolve(httpJson(completedBody(true)));
      }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Layout recheck" onToggleSidebar={() => {}} />));
      await screen.findByText("layout question");
      act(() => {
        client._emitChat(chatId, {
          event: "goal_status", chat_id: chatId, status: "running", started_at: 2_200, turn_id: turnId,
        });
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, text: "layout partial", turn_id: turnId,
          turn_seq: 2, stream_id: "layout-answer",
        });
      });
      await screen.findByText("layout partial");
      act(() => client._emitSessionUpdate(chatId, "thread"));
      await waitFor(() => expect(historyCalls).toBe(2));
      act(() => {
        for (const event of streamedThreadPayload(chatId, [
          { role: "user", content: "newer layout question", turnId: newerTurnId },
        ]).events) client._emitChat(chatId, event);
        client._emitChat(chatId, {
          event: "goal_status", chat_id: chatId, status: "running", started_at: 2_300, turn_id: newerTurnId,
        });
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, text: "newer layout partial", turn_id: newerTurnId,
          turn_seq: 2, stream_id: "newer-layout-answer",
        });
      });
      await screen.findByText("newer layout partial");
      await act(async () => finishRefresh(httpJson(completedBody(false))));
      await screen.findByText("layout canonical answer");
      expect(screen.queryByText("layout partial")).not.toBeInTheDocument();
      expect(screen.getByText("newer layout partial")).toBeInTheDocument();
      expect(client.reconcileCanonicalCompletion).not.toHaveBeenCalled();
      expect(client.isRunCompleted(chatId, turnId)).toBe(true);
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      act(() => client._emitSessionUpdate(chatId, "thread"));
      await screen.findByText("newer layout complete");
      expect(historyCalls).toBe(3);
      expect(screen.getByText("layout canonical answer")).toBeInTheDocument();
      expect(screen.queryByText("layout partial")).not.toBeInTheDocument();
      expect(screen.queryByText("newer layout partial")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      expect(client.reconcileCanonicalCompletion).toHaveBeenCalledTimes(1);
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const oldTurnId = "turn-old";
      let newTurnId = "";
      let chatACalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("websocket%3Achat-version-a/webui-thread")) {
          chatACalls += 1;
          const rows: StreamedFixtureRow[] = [
            { role: "user", content: "old question", turnId: oldTurnId },
            { role: "assistant", content: "old answer", turnId: oldTurnId, streamId: "old-answer" },
          ];
          if (chatACalls > 2) rows.push(
            { role: "user", content: "new question", turnId: newTurnId },
            { role: "assistant", content: "partial answer completed", turnId: newTurnId, streamId: "new-answer" },
          );
          return httpJson({
            ...streamedThreadPayload("chat-version-a", rows, chatACalls <= 2 ? [oldTurnId] : [oldTurnId, newTurnId]),
            has_pending_tool_calls: false,
          });
        }
        if (url.includes("websocket%3Achat-version-b/webui-thread")) {
          return httpJson(transcriptFromSimpleMessages([{ role: "user", content: "other chat" }]));
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      const view = (chatId: string) => wrap(client, <ThreadShell session={session(chatId)} title={`Chat ${chatId}`} onToggleSidebar={() => {}} />);
      const { rerender } = render(view("chat-version-a"));
      await waitFor(() => expect(screen.getByText("old answer")).toBeInTheDocument());
      act(() => client._emitSessionUpdate("chat-version-a"));
      await waitFor(() => expect(chatACalls).toBe(2));
      fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "new question" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(client.sendMessage).toHaveBeenCalledTimes(1));
      newTurnId = (client.sendMessage.mock.calls[0]?.[3] as { turnId?: string } | undefined)?.turnId ?? "";
      expect(newTurnId).not.toBe("");
      act(() => {
        client._emitChat("chat-version-a", {
          event: "goal_status", chat_id: "chat-version-a", status: "running", started_at: 2_000, turn_id: newTurnId,
        });
        client._emitChat("chat-version-a", {
          event: "delta", chat_id: "chat-version-a", text: "partial answer",
          turn_id: newTurnId, turn_seq: 2, stream_id: "new-answer",
        });
      });
      await waitFor(() => expect(screen.getByText("partial answer")).toBeInTheDocument());
      rerender(view("chat-version-b"));
      await waitFor(() => expect(screen.getByText("other chat")).toBeInTheDocument());
      act(() => client._emitStatus("reconnecting"));
      act(() => client._emitStatus("open"));
      rerender(view("chat-version-a"));
      await waitFor(() => expect(chatACalls).toBe(3));
      await waitFor(() => expect(screen.getByText("partial answer completed")).toBeInTheDocument());
      expect(screen.queryByText("partial answer")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    const client = makeClient();
    const oldTurnId = "turn-before-refresh";
    let historyCalls = 0;
    let resolveRefresh: ((value: { ok: boolean; status: number; json: () => Promise<unknown> }) => void) | null = null;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      if (!String(input).includes("websocket%3Arun-generation-chat/webui-thread")) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }
      historyCalls += 1;
      if (historyCalls === 1) {
        return Promise.resolve(httpJson(transcriptFromSimpleMessages([
          { role: "user", content: "old question", turnId: oldTurnId },
          { role: "assistant", content: "old answer", turnId: oldTurnId },
        ])));
      }
      return new Promise((resolve) => { resolveRefresh = resolve; });
    }));
    render(wrap(client, <ThreadShell session={session("run-generation-chat")} title="Run generation chat" onToggleSidebar={() => {}} />));
    await waitFor(() => expect(screen.getByText("old answer")).toBeInTheDocument());
    act(() => client._emitSessionUpdate("run-generation-chat", "thread"));
    await waitFor(() => expect(historyCalls).toBe(2));
    const newTurnId = "turn-started-during-refresh";
    act(() => {
      client._emitChat("run-generation-chat", {
        event: "goal_status", chat_id: "run-generation-chat", status: "running", started_at: 3_000, turn_id: newTurnId,
      });
    });
    const input = screen.getByRole("textbox", { name: "Message input" });
    fireEvent.change(input, { target: { value: "queued for the new run" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(client.sendMessage).not.toHaveBeenCalled();
    await act(async () => {
      resolveRefresh?.(httpJson({
        ...transcriptFromSimpleMessages([
          { role: "user", content: "old question", turnId: oldTurnId },
          { role: "assistant", content: "old answer", turnId: oldTurnId },
        ]),
        has_pending_tool_calls: false,
      }));
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it("remembers explicit completions, fences post-completion frames, avoids reviving completed runs, and reconciles empty answers", async () => {
    {
      const client = makeClient();
      const turnId = "turn-completed-before-load";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Ainitial-completion/webui-thread")) {
          return httpJson({
            ...transcriptFromSimpleMessages([{ role: "user", content: "previous question", turnId }]),
            has_pending_tool_calls: false,
            completed_turn_ids: [turnId],
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("initial-completion")} title="Initial completion" onToggleSidebar={() => {}} />));
      await screen.findByText("previous question");
      act(() => client._emitChat("initial-completion", {
        event: "goal_status", chat_id: "initial-completion", turn_id: turnId, status: "running", started_at: 4_000,
      }));
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      act(() => client._emitChat("initial-completion", {
        event: "goal_status", chat_id: "initial-completion", turn_id: "new-turn", status: "running", started_at: 5_000,
      }));
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const turnId = "turn-http-won";
      let historyCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Alate-frame-chat/webui-thread")) {
          historyCalls += 1;
          return httpJson({
            ...streamedThreadPayload("late-frame-chat",
              historyCalls === 1
                ? [{ role: "user", content: "question", turnId }]
                : [
                    { role: "user", content: "question", turnId },
                    { role: "assistant", content: "canonical complete answer", turnId, streamId: "http-won-answer" },
                  ],
              historyCalls === 1 ? [] : [turnId],
            ),
            has_pending_tool_calls: false,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("late-frame-chat")} title="Late frame chat" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("question")).toBeInTheDocument());
      act(() => {
        client._emitChat("late-frame-chat", {
          event: "goal_status", chat_id: "late-frame-chat", status: "running", started_at: 4_000, turn_id: turnId,
        });
        client._emitChat("late-frame-chat", {
          event: "delta", chat_id: "late-frame-chat", text: "partial",
          turn_id: turnId, turn_seq: 2, stream_id: "http-won-answer",
        });
      });
      await waitFor(() => expect(screen.getByText("partial")).toBeInTheDocument());
      act(() => client._emitSessionUpdate("late-frame-chat", "thread"));
      await waitFor(() => expect(screen.getByText("canonical complete answer")).toBeInTheDocument());
      act(() => {
        client._emitChat("late-frame-chat", {
          event: "delta", chat_id: "late-frame-chat", text: " delayed duplicate",
          turn_id: turnId, turn_seq: 2, stream_id: "http-won-answer",
        });
        client._emitChat("late-frame-chat", { event: "turn_end", chat_id: "late-frame-chat", turn_id: turnId, turn_seq: 4 });
        client._emitSessionUpdate("late-frame-chat");
      });
      await waitFor(() => expect(historyCalls).toBe(3));
      expect(screen.getAllByText("canonical complete answer")).toHaveLength(1);
      expect(screen.queryByText("partial")).not.toBeInTheDocument();
      expect(screen.queryByText(" delayed duplicate")).not.toBeInTheDocument();
      expect(screen.queryByText("canonical complete answer delayed duplicate")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const turnId = "turn-visibility-complete";
      let chatACalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("websocket%3Avisibility-complete-a/webui-thread")) {
          chatACalls += 1;
          return httpJson({
            ...transcriptFromSimpleMessages(chatACalls === 1
              ? [{ role: "user", content: "question", turnId }]
              : [
                  { role: "user", content: "question", turnId },
                  { role: "assistant", content: "completed while hidden", turnId },
                ]),
            has_pending_tool_calls: false,
          });
        }
        if (url.includes("websocket%3Avisibility-complete-b/webui-thread")) {
          return httpJson(transcriptFromSimpleMessages([{ role: "user", content: "other thread" }]));
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      const view = (chatId: string) => wrap(client, <ThreadShell session={session(chatId)} title={`Chat ${chatId}`} onToggleSidebar={() => {}} />);
      const { rerender } = render(view("visibility-complete-a"));
      await waitFor(() => expect(screen.getByText("question")).toBeInTheDocument());
      act(() => {
        client._emitChat("visibility-complete-a", {
          event: "goal_status", chat_id: "visibility-complete-a", status: "running", started_at: 5_000, turn_id: turnId,
        });
      });
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      act(() => client._emitSessionUpdate("visibility-complete-a", "thread"));
      await waitFor(() => expect(screen.getByText("completed while hidden")).toBeInTheDocument());
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      expect(client.getRunState("visibility-complete-a").startedAt).toBeNull();
      rerender(view("visibility-complete-b"));
      await waitFor(() => expect(screen.getByText("other thread")).toBeInTheDocument());
      rerender(view("visibility-complete-a"));
      await waitFor(() => expect(screen.getByText("completed while hidden")).toBeInTheDocument());
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    const client = makeClient();
    const turnId = "turn-empty-answer";
    let historyCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Aempty-answer/webui-thread")) {
        historyCalls += 1;
        return httpJson({
          ...transcriptFromSimpleMessages([{ role: "user", content: "stop", turnId }]),
          has_pending_tool_calls: historyCalls === 1,
          completed_turn_ids: historyCalls === 1 ? [] : [turnId],
        });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(client, <ThreadShell session={session("empty-answer")} title="Empty answer" onToggleSidebar={() => {}} />));
    await waitFor(() => expect(screen.getByText("stop")).toBeInTheDocument());
    act(() => {
      client._emitChat("empty-answer", {
        event: "goal_status", chat_id: "empty-answer", status: "running", started_at: 5_000, turn_id: turnId,
      });
    });
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    act(() => client._emitSessionUpdate("empty-answer", "thread"));
    await waitFor(() => expect(historyCalls).toBe(2));
    await waitFor(() => expect(client.reconcileCanonicalCompletion).toHaveBeenCalledWith(
      "empty-answer", expect.any(Number), expect.arrayContaining([turnId]),
      expect.objectContaining({ observedTurnIds: [turnId], hasPendingToolCalls: false }),
    ));
    expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
  });
});
