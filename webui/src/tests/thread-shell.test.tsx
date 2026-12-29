import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadShell } from "@/components/thread/ThreadShell";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { FilePreviewStore } from "@/hooks/useFilePreviewState";
import { makeClient, wrap, expectSendMessageWithTurn, session, resetThreadSubtest, setupThreadShell, findSideActions } from "./thread-shell-fixtures";
import { transcriptFromSimpleMessages, streamedThreadPayload, httpJson, type StreamedFixtureRow } from "./thread-shell-payloads";
import { ToastProvider } from "@/components/ui/toast";
import * as clipboard from "@/lib/clipboard";
import { CLI_APPS_CHANGED_EVENT } from "@/lib/cli-app-events";
import type { CliAppsPayload, UIMessage, SettingsPayload } from "@/lib/types";
import { preloadMarkdownText } from "@/components/MarkdownText";
import { modelSettings, settingsWithFastPreset, optionsSettings } from "./thread-shell-settings";

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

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

  it("hands off painted rows and the pending frame on a keyed same-chat pane remount", async () => {
    const client = makeClient();
    const cache = new ThreadMessageCache(() => false);
    const chatId = "pane-handoff";
    const wire = { chat_id: chatId, turn_id: "active", stream_id: "stream" };
    vi.mocked(fetch).mockImplementation(async (input) => (
      String(input).includes("/webui-thread")
        ? httpJson(transcriptFromSimpleMessages([{ role: "user", content: "Initial question", turnId: "active" }]))
        : { ok: false, status: 404, json: async () => ({}) }
    ) as Response);
    const pane = (key: string) => wrap(client, <ThreadShell key={key} session={session(chatId)}
      title="Pane handoff" messageCache={cache} onToggleSidebar={() => {}} />);
    const view = render(pane("secondary"));
    await screen.findByText("Initial question");
    act(() => {
      client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: "active", status: "running", started_at: 100 });
      client._emitChat(chatId, { ...wire, event: "delta", turn_seq: 2, text: "painted" });
    });
    await screen.findByText("painted");
    act(() => client._emitChat(chatId, { ...wire, event: "delta", turn_seq: 3, text: " pending" }));
    view.rerender(pane("tab-root"));
    act(() => client._emitChat(chatId, { ...wire, event: "delta", turn_seq: 4, text: " suffix" }));
    await screen.findByText("painted pending suffix");
  });

  it("sends merged queued follow-ups after the previous reply and before refresh resolves", async () => {
    for (const [pendingTools, remount] of [[false, false], [true, false], [false, true]] as const) {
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
      const shell = () => wrap(client, <ThreadShell session={session(chatId)} title="Queued chat" onToggleSidebar={() => {}} />);
      const view = render(shell());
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
        if (remount) view.unmount();
        act(() => {
          client._emitChat(chatId, { event: "message", chat_id: chatId, turn_id: owner, turn_seq: 2, text: "First reply" });
          client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: owner });
        });
        if (remount) render(shell());
        await waitFor(() => expectSendMessageWithTurn(client, chatId, "first persisted follow-up\nsecond persisted follow-up"));
        expect(screen.queryByRole("group", { name: "Waiting to send" }), String(pendingTools)).not.toBeInTheDocument();
        const reply = await screen.findByText("First reply");
        const followUp = await screen.findByText("first persisted follow-up second persisted follow-up");
        expect(reply.compareDocumentPosition(followUp) & Node.DOCUMENT_POSITION_FOLLOWING, `remount=${remount}`).toBeTruthy();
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
  });

  it.each([false, true])("sends merged queued follow-ups once after a temporary reply (remount=%s)", async (remount) => {
    const client = makeClient();
    const chatId = "temporary-queued-follow-ups";
    const temporary = () => wrap(client, <ThreadShell session={session(chatId)} title="Temporary chat" temporary
      temporaryChatIds={[chatId]} onToggleSidebar={() => {}} />);
    const view = render(temporary());
    act(() => client._emitChat(chatId, {
      event: "goal_status", chat_id: chatId, turn_id: "temporary-owner", status: "running", started_at: 1_000,
    }));
    const input = screen.getByLabelText("Message input");
    for (const text of ["first temporary follow-up", "second temporary follow-up"]) {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    expect(client.sendMessage).not.toHaveBeenCalled();
    if (remount) view.unmount();
    act(() => {
      client._emitChat(chatId, { event: "message", chat_id: chatId, turn_id: "temporary-owner", turn_seq: 2, text: "Temporary reply" });
      client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: "temporary-owner" });
    });
    if (remount) render(temporary());
    await waitFor(() => expectSendMessageWithTurn(client, chatId, "first temporary follow-up\nsecond temporary follow-up"));
    const reply = await screen.findByText("Temporary reply");
    const followUp = await screen.findByText("first temporary follow-up second temporary follow-up");
    expect(reply.compareDocumentPosition(followUp) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("cancels active or blocked goals via system command and handles offline and retryable cancellation failures", async () => {
    for (const status of ["active", "blocked"] as const) {
      const client = makeClient();
      const chatId = `cancel-${status}`;
      let complete!: () => void;
      client.sendSystemCommand.mockImplementation(() => new Promise<void>((resolve) => { complete = resolve; }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Goal" onToggleSidebar={() => {}} />));
      await act(async () => {});
      act(() => {
        client._emitChat(chatId, { event: "goal_state", chat_id: chatId, goal_state: { active: status === "active", status, objective: "Ship the release" } });
        client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: "running-turn", status: "running", started_at: 100 });
        client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: "running-turn", stream_id: "live", text: "Still responding" });
      });
      await screen.findByText("Still responding");
      expect(screen.getByRole("button", { name: "Stop response" })).toBeVisible();
      const input = screen.getByRole("textbox", { name: "Message input" });
      fireEvent.change(input, { target: { value: "Keep my draft" } });
      fireEvent.click(await screen.findByRole("button", { name: "Show full goal" }));
      const goalDialog = screen.getByRole("dialog", { name: "Goal" });
      fireEvent.click(within(goalDialog).getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("dialog", { name: "Goal" })).not.toBeInTheDocument();
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Show full goal" }));
      const button = screen.getByRole("button", { name: "Cancel goal" });
      fireEvent.click(button);
      const cancelAlert = screen.getByRole("alertdialog", { name: "Cancel this goal?" });
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      fireEvent.click(within(cancelAlert).getByRole("button", { name: "Cancel" }));
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      fireEvent.click(button);
      fireEvent.click(within(screen.getByRole("alertdialog", { name: "Cancel this goal?" })).getByRole("button", { name: "Cancel goal" }));
      expect(button).toBeDisabled();
      fireEvent.click(button);
      expect(client.sendSystemCommand).toHaveBeenCalledTimes(1);
      expect(client.sendSystemCommand).toHaveBeenCalledWith(chatId, "/cancel_goal");
      expect(screen.getByRole("dialog", { name: "Goal" })).toBeVisible();
      expect(input).toHaveValue("Keep my draft");
      expect(client.sendMessage).not.toHaveBeenCalled();
      expect(client.finishRunLocally).not.toHaveBeenCalled();
      expect(client.getRunState(chatId).active).toBe(true);
      act(() => {
        if (status === "active") client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: "running-turn" });
        client._emitChat(chatId, { event: "goal_state", chat_id: chatId, goal_state: { active: false } });
      });
      await waitFor(() => expect(screen.queryByRole("button", { name: "Show full goal" })).not.toBeInTheDocument());
      await act(async () => complete());
      expect(input).toHaveValue("Keep my draft");
      expect(within(screen.getByTestId("thread-message-region")).queryByText("/cancel_goal")).not.toBeInTheDocument();
      fireEvent.change(input, { target: { value: "" } });
      if (status === "blocked") {
        act(() => client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: "running-turn", stream_id: "live", text: " after goal cancellation" }));
        expect(await screen.findByText("Still responding after goal cancellation")).toBeVisible();
        expect(screen.getByRole("button", { name: "Stop response" })).toBeVisible();
      } else {
        expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      }
      await resetThreadSubtest();
    }

    const client = makeClient();
    const chatId = "cancel-failure";
    render(<ToastProvider>{wrap(client, <ThreadShell session={session(chatId)} title="Goal" onToggleSidebar={() => {}} />)}</ToastProvider>);
    await act(async () => {});
    act(() => {
      client._emitChat(chatId, { event: "goal_state", chat_id: chatId, goal_state: { active: false, status: "blocked", objective: "Ship the release" } });
      client._emitStatus("closed");
    });
    fireEvent.click(await screen.findByRole("button", { name: "Show full goal" }));
    const button = screen.getByRole("button", { name: "Cancel goal" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(client.sendSystemCommand).not.toHaveBeenCalled();
    act(() => client._emitStatus("open"));
    fireEvent.click(button);
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Cancel this goal?" })).getByRole("button", { name: "Cancel goal" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not cancel goal. Try again.");
    expect(button).toBeEnabled();
    expect(screen.getByRole("dialog", { name: "Goal" })).toBeVisible();
    client.sendSystemCommand.mockImplementationOnce(async () => {
      client._emitChat(chatId, { event: "goal_state", chat_id: chatId, goal_state: { active: false } });
    });
    fireEvent.click(button);
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Cancel this goal?" })).getByRole("button", { name: "Cancel goal" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Show full goal" })).not.toBeInTheDocument());
    expect(client.sendSystemCommand).toHaveBeenCalledTimes(2);
  });

  it("handles typed /cancel_goal without interrupting streams and opens slash commands on blank welcome", async () => {
    {
      const client = makeClient();
      const chatId = "cancel-slash";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/api/commands")
        ? httpJson({ commands: [{ command: "/cancel_goal", title: "Cancel goal", description: "Cancel the goal", icon: "square", lifecycle: "side_channel", accepts_args: false }] })
        : new Response(null, { status: 404 })));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Goal" onToggleSidebar={() => {}} />), { wrapper: ToastProvider });
      await act(async () => {});
      act(() => {
        client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: "unrelated", status: "running", started_at: 100 });
        client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: "unrelated", stream_id: "live", text: "Unrelated reply" });
        client._emitStatus("closed");
      });
      const input = screen.getByRole("textbox", { name: "Message input" });
      fireEvent.change(input, { target: { value: "/cancel_goal" } });
      expect(await screen.findByRole("option", { name: /Cancel goal/ })).toBeVisible();
      fireEvent.keyDown(input, { key: "Escape" });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(await screen.findByText("Reconnect to cancel the goal.")).toBeVisible();
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      expect(input).toHaveValue("/cancel_goal");
      act(() => client._emitStatus("open"));
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      expect(client.sendMessage).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(input).toHaveValue(""));
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      expectSendMessageWithTurn(client, chatId, "/cancel_goal");
      const region = within(screen.getByTestId("thread-message-region"));
      expect(region.getByTestId("message-slash-command")).toHaveTextContent("/cancel_goal");
      act(() => client._emitChat(chatId, {
        event: "message", chat_id: chatId, turn_id: client.sendMessage.mock.calls[0][3]?.turnId,
        side_channel: true, text: "No goal to cancel.",
      }));
      expect(await region.findByText("No goal to cancel.")).toBeVisible();
      expect(client.finishRunLocally).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeVisible();
      await resetThreadSubtest();
    }

    const client = makeClient();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/api/commands")) {
        return httpJson({
          commands: [{
            command: "/inspect", title: "Inspect session", description: "Inspect a session.",
            icon: "history", arg_hint: "[n]", lifecycle: "side_channel", accepts_args: true,
          }],
        });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(client, <ThreadShell session={null} title="nanobot" onToggleSidebar={() => {}} />));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      "/api/commands", expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
    ));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
    expect(screen.getByRole("listbox", { name: "Slash commands" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/inspect/i })).toBeInTheDocument();
  });

  it("loads mention catalogs on demand, retries failed loads, and offers cross-project sessions in restricted mode", async () => {
    {
      const originalFetch = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation((input, init) => {
        if (String(input).includes("cli-apps")) return Promise.resolve(httpJson({ apps: [], installed_count: 0 }));
        if (String(input).includes("mcp-presets")) return Promise.resolve(httpJson({ presets: [], installed_count: 0 }));
        return originalFetch(input, init);
      });
      render(wrap(makeClient(), <ThreadShell session={session("lazy-mentions")} title="Lazy mentions" onToggleSidebar={() => {}} />));
      const input = await screen.findByLabelText("Message input");
      const catalogCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => /cli-apps|mcp-presets/.test(String(url)));
      fireEvent.change(input, { target: { value: "hello", selectionStart: 5 } });
      fireEvent(window, new Event("focus"));
      expect(catalogCalls()).toHaveLength(0);
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      await waitFor(() => expect(catalogCalls()).toHaveLength(2));
      fireEvent(window, new Event("focus"));
      fireEvent.change(input, { target: { value: "@app", selectionStart: 4 } });
      fireEvent.change(input, { target: { value: "", selectionStart: 0 } });
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      expect(catalogCalls()).toHaveLength(2);
      await resetThreadSubtest();
    }

    {
      vi.mocked(fetch).mockResolvedValue({ ok: false, status: 503, json: async () => ({}) } as Response);
      render(wrap(makeClient(), <ThreadShell session={session("retry-mentions")} title="Retry mentions" onToggleSidebar={() => {}} />));
      const input = await screen.findByLabelText("Message input");
      const catalogCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => /cli-apps|mcp-presets/.test(String(url)));
      await act(async () => { fireEvent.change(input, { target: { value: "@", selectionStart: 1 } }); });
      expect(catalogCalls()).toHaveLength(2);
      fireEvent.change(input, { target: { value: "", selectionStart: 0 } });
      await act(async () => { fireEvent.change(input, { target: { value: "@", selectionStart: 1 } }); });
      expect(catalogCalls()).toHaveLength(4);
      await resetThreadSubtest();
    }

    const client = makeClient();
    const currentScope = { project_path: "/projects/current", access_mode: "restricted" as const };
    const sameProject = {
      ...session("same-project"), title: "Same project", workspaceScope: currentScope,
      handle: { id: "handle_11111111111111111111111111111111", name: "same-1111111111" },
    };
    const otherProject = {
      ...session("other-project"), title: "Other project",
      workspaceScope: { project_path: "/projects/other", access_mode: "restricted" as const },
      handle: { id: "handle_22222222222222222222222222222222", name: "other-2222222222" },
    };
    render(wrap(client, <ThreadShell
      session={session("current")} sessions={[sameProject, otherProject]}
      title="Current" onToggleSidebar={() => {}} workspaceScope={currentScope}
    />));
    const input = await screen.findByLabelText("Message input");
    fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
    expect(screen.getByRole("option", { name: /Same project/i })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Other project/i })).toBeInTheDocument();
  });

  it("updates @ CLI app suggestions from install broadcasts, ignores stale catalog races, and preserves apps across transient refresh failures", async () => {
    const gimpPayload = (catalogUpdatedAt: string): CliAppsPayload => ({
      apps: [{
        name: "gimp", display_name: "GIMP", category: "image", description: "Image editing",
        requires: "", source: "harness", entry_point: "cli-anything-gimp",
        install_supported: true, installed: true, available: true, status: "installed",
        logo_url: null, brand_color: "#5C5543", skill_installed: true,
      }],
      installed_count: 1,
      catalog_updated_at: catalogUpdatedAt,
    });

    {
      render(wrap(makeClient(), <ThreadShell session={session("chat-cli-apps")} title="Chat chat-cli-apps" onToggleSidebar={() => {}} />));
      const input = await screen.findByLabelText("Message input");
      expect(screen.queryByRole("listbox", { name: "Mentions" })).not.toBeInTheDocument();
      await act(async () => {
        window.dispatchEvent(new CustomEvent(CLI_APPS_CHANGED_EVENT, { detail: gimpPayload("2026-04-18") }));
      });
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      expect(screen.getByRole("listbox", { name: "Mentions" })).toBeInTheDocument();
      expect(screen.getByRole("option", { name: /@gimp/i })).toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      let resolveCatalog!: (response: Response) => void;
      const pendingCatalog = new Promise<Response>((resolve) => { resolveCatalog = resolve; });
      vi.mocked(fetch).mockImplementation((input) => {
        if (String(input).includes("/api/settings/cli-apps?installed_only=1")) return pendingCatalog;
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response);
      });
      render(wrap(makeClient(), <ThreadShell session={session("chat-cli-race")} title="Chat chat-cli-race" onToggleSidebar={() => {}} />));
      const input = await screen.findByLabelText("Message input");
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/settings/cli-apps?installed_only=1", expect.anything()));
      await act(async () => {
        window.dispatchEvent(new CustomEvent(CLI_APPS_CHANGED_EVENT, { detail: gimpPayload("2026-07-30") }));
        resolveCatalog(httpJson({ apps: [], installed_count: 0 }));
        await pendingCatalog;
      });
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      expect(screen.getByRole("option", { name: /@gimp/i })).toBeInTheDocument();
      await resetThreadSubtest();
    }

    const obsidianPayload: CliAppsPayload = {
      apps: [{
        name: "obsidian-agent-cli", display_name: "Obsidian", category: "productivity",
        description: "Obsidian automation", requires: "", source: "harness",
        entry_point: "cli-anything-obsidian", install_supported: true, installed: true,
        available: true, status: "installed", logo_url: null, brand_color: "#7C3AED", skill_installed: true,
      }],
      installed_count: 1,
      catalog_updated_at: "2026-07-14",
    };
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).includes("/api/settings/cli-apps?installed_only=1")) throw new Error("temporary catalog failure");
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    render(wrap(makeClient(), <ThreadShell session={session("chat-cli-refresh")} title="Chat chat-cli-refresh" onToggleSidebar={() => {}} />));
    const input = await screen.findByLabelText("Message input");
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CLI_APPS_CHANGED_EVENT, { detail: obsidianPayload }));
    });
    const mention = "@obsidian-agent-cli";
    fireEvent.change(input, { target: { value: mention, selectionStart: mention.length } });
    expect(screen.getByRole("option", { name: /@obsidian-agent-cli/i })).toBeInTheDocument();
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(screen.getByRole("option", { name: /@obsidian-agent-cli/i })).toBeInTheDocument();
    expect(screen.getByTestId("composer-cli-mention-obsidian-agent-cli")).toHaveTextContent("@Obsidian");
    expect(input).toHaveValue("@Obsidian");
  });

  it("submits named /trigger without flashing or persisting a user bubble in new and existing chats while showing the creation toast", async () => {
    const client = makeClient();
    const command = `nanobot --home /tmp/team trigger trg_new "message"`;
    let confirm!: () => void;
    client.sendSystemCommand.mockImplementationOnce(() => new Promise((resolve) => {
      confirm = () => resolve({ command_result: { command: "/trigger", trigger: { id: "trg_new", name: "Release monitor", command } } });
    }));
    let resolveCreate!: (id: string) => void;
    const onCreateChat = vi.fn(() => new Promise<string>((resolve) => { resolveCreate = resolve; }));

    const { rerender } = render(wrap(
      client,
      <ThreadShell
        session={null}
        title="New chat"
        onToggleSidebar={() => {}}
        onCreateChat={onCreateChat}
      />,
    ), { wrapper: ToastProvider });

    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/trigger Release monitor" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(onCreateChat).toHaveBeenCalledOnce());
    expect(within(screen.getByRole("status")).queryByText("/trigger Release monitor")).not.toBeInTheDocument();

    await act(async () => {
      resolveCreate("chat-trigger-new");
    });
    rerender(wrap(
      client,
      <ThreadShell
        session={session("chat-trigger-new")}
        title="New chat"
        onToggleSidebar={() => {}}
        onCreateChat={onCreateChat}
      />,
    ));

    await waitFor(() => expect(client.sendSystemCommand).toHaveBeenCalledWith("chat-trigger-new", "/trigger Release monitor", expect.any(Object)));
    expect(client.sendMessage).not.toHaveBeenCalled();
    rerender(wrap(client, <ThreadShell session={session("other-chat")} title="Other chat" onToggleSidebar={() => {}} />));
    await act(async () => confirm());

    expect(await screen.findByText("Trigger created: Release monitor")).toBeVisible();
    const copy = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
      fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
      expect(await screen.findByText("Copied")).toBeVisible();
      expect(copy.mock.calls).toEqual([[command], [command]]);
    } finally { copy.mockRestore(); }
    expect(screen.queryByText("/trigger Release monitor")).not.toBeInTheDocument();

    client.sendSystemCommand.mockResolvedValueOnce({ text: "Trigger name already exists." });
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/TRIGGER@bot\tDeploy check" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(await screen.findByText("Trigger name already exists.")).toBeVisible();
  });
});

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("shows legacy and live context usage, clears on compaction, closes on new chat, and restores only with newer usage", async () => {
    {
      const client = makeClient();
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Ausage-chart/webui-thread")) {
          return Promise.resolve(httpJson({
            schemaVersion: 3,
            messages: [
              {
                id: "assistant-1", role: "assistant", content: "First response", turnId: "turn-1", createdAt: 1_000,
                usage: { prompt_tokens: 18_000, completion_tokens: 280, cached_tokens: 12_000, request_count: 2 },
                roundUsages: [
                  { prompt_tokens: 8_000, completion_tokens: 120, cached_tokens: 2_000 },
                  { prompt_tokens: 10_000, completion_tokens: 160, cached_tokens: 10_000 },
                ],
              },
              {
                id: "assistant-2", role: "assistant", content: "Second response", turnId: "turn-2", createdAt: 2_000,
                contextWindowTokens: 65_536,
                usage: { prompt_tokens: 29_400, completion_tokens: 416, cached_tokens: 26_180, context_tokens: 14_700, request_count: 2 },
                roundUsages: [
                  { prompt_tokens: 13_000, completion_tokens: 180, cached_tokens: 10_000 },
                  { prompt_tokens: 16_400, completion_tokens: 236, cached_tokens: 16_180 },
                ],
              },
            ] satisfies UIMessage[],
          }));
        }
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      render(wrap(client, <ThreadShell session={session("usage-chart")} title="Usage chart" onToggleSidebar={() => {}}
        settingsSnapshot={modelSettings("openai-codex/gpt-5.5", "openai_codex")} />, "openai-codex/gpt-5.5"));
      const trigger = await screen.findByTestId("composer-context-usage");
      fireEvent.click(trigger);
      expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "22");
      expect(screen.getByRole("button", { name: "Play context history" })).toBeDisabled();
      expect(screen.getByTestId("composer-context-meter")).toBeInTheDocument();
      for (const phase of ["started", "failed"] as const) {
        act(() => client._emitChat("usage-chart", {
          event: "context_compaction", chat_id: "usage-chart", compaction_id: "failed", phase,
        }));
        expect(screen.getByTestId("composer-context-meter")).toBeInTheDocument();
      }
      act(() => client._emitChat("usage-chart", {
        event: "context_compaction", chat_id: "usage-chart", compaction_id: "success", phase: "succeeded",
      }));
      expect(screen.getByTestId("composer-context-usage")).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("progressbar", { name: "Context" })).not.toHaveAttribute("aria-valuenow");
      expect(screen.queryByTestId("composer-context-meter")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("composer-context-usage"));
      await waitFor(() => expect(screen.getByTestId("composer-context-usage")).toHaveAttribute("aria-expanded", "false"));
      expect(screen.getByTestId("composer-context-usage")).toHaveAccessibleName("Open context usage");
      expect(screen.queryByTestId("composer-context-meter")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const envelope = { chat_id: "live-usage", turn_id: "live-turn" };
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(
        String(input).includes("websocket%3Alive-usage/webui-thread")
          ? httpJson({ schemaVersion: 3, projection: "events", active_turn_id: "live-turn", has_pending_tool_calls: true,
              events: [{ ...envelope, event: "user_message", text: "Waiting for answer", starts_turn: true, turn_seq: 0 }] })
          : { ok: false, status: 404, json: async () => ({}) },
      )));
      const footer = document.createElement("div");
      document.body.append(footer);
      try {
        const view = render(wrap(client, <ThreadShell composerPortalTarget={footer}
          session={session("live-usage")} title="Live usage" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")} />));
        await screen.findByText("Waiting for answer");
        act(() => client._emitChat("live-usage", { ...envelope, event: "model_request", request_id: "first", run_id: "run",
          phase: "completed", sequence: 1, turn_seq: 1, context_window_tokens: 1000,
          usage: { prompt_tokens: 100, context_tokens: 100 },
          context_graph: { nodes: [{ path: "/first.md", name: "first.md", state: "loaded", tokens: 40 }], edges: [] },
        }));
        const trigger = await screen.findByTestId("composer-context-usage");
        const host = document.querySelector(".thread-preview-layout")!;
        Object.defineProperty(host, "clientWidth", { value: 1000 });
        fireEvent(window, new Event("resize"));
        fireEvent.click(trigger);
        expect(await screen.findByRole("button", { name: "/first.md, Loaded, About 40 tokens" })).toBeInTheDocument();
        expect(screen.getByTestId("context-sidebar")).toBeInTheDocument();
        await act(async () => view.rerender(wrap(client, <ThreadShell composerPortalTarget={footer}
          session={null} title="New conversation" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")} />)));
        await waitFor(() => expect(screen.queryByTestId("context-sidebar")).not.toBeInTheDocument());
        expect(footer).toContainElement(screen.getByRole("textbox"));
      } finally {
        footer.remove();
      }
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const envelope = { chat_id: "live-usage", turn_id: "live-turn" };
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(
        String(input).includes("websocket%3Alive-usage/webui-thread")
          ? httpJson({ schemaVersion: 3, projection: "events", active_turn_id: "live-turn", has_pending_tool_calls: true,
              events: [{ ...envelope, event: "user_message", text: "Waiting for answer", starts_turn: true, turn_seq: 0 }] })
          : { ok: false, status: 404, json: async () => ({}) },
      )));
      const footer = document.createElement("div");
      document.body.append(footer);
      try {
        const view = render(wrap(client, <ThreadShell
          composerPortalTarget={footer}
          session={session("live-usage")} title="Live usage" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")}
        />));
        await screen.findByText("Waiting for answer");
        act(() => client._emitChat("live-usage", { ...envelope, event: "model_request", request_id: "first", run_id: "run",
          phase: "completed", sequence: 1, turn_seq: 1, context_window_tokens: 1000,
          usage: { prompt_tokens: 100, completion_tokens: 10, context_tokens: 100, request_count: 1 },
          round_usages: [{ prompt_tokens: 100, completion_tokens: 10 }],
          context_graph: { nodes: [{ path: "/first.md", name: "first.md", state: "loaded", tokens: 40 }], edges: [] },
        }));
        const trigger = await screen.findByTestId("composer-context-usage");
        expect(trigger).toHaveAccessibleName("Context 10%. Open context usage");
        act(() => client._emitChat("live-usage", { ...envelope, event: "model_request", request_id: "second", run_id: "run",
          phase: "completed", sequence: 2, turn_seq: 2, context_window_tokens: 1000,
          usage: { prompt_tokens: 300, completion_tokens: 20, context_tokens: 200, request_count: 2 },
          round_usages: [{ prompt_tokens: 100, completion_tokens: 10 }, { prompt_tokens: 200, completion_tokens: 10 }],
          context_graph: { nodes: [{ path: "/second.md", name: "second.md", state: "loaded", tokens: 60 }], edges: [] },
        }));
        expect(trigger).toHaveAccessibleName("Context 20%. Open context usage");
        const input = screen.getByRole("textbox");
        expect(footer).toContainElement(input);
        fireEvent.change(input, { target: { value: "Preserve this draft" } });
        const host = document.querySelector(".thread-preview-layout")!;
        Object.defineProperty(host, "clientWidth", { value: 1000 });
        fireEvent(window, new Event("resize"));
        act(() => input.focus());
        fireEvent.click(trigger);
        expect(host.querySelector(".thread-conversation")).toContainElement(input);
        expect(footer).not.toContainElement(input);
        expect(input).toHaveValue("Preserve this draft");
        expect(input).toHaveFocus();
        expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "20");
        expect(await screen.findByRole("button", { name: "/second.md, Loaded, About 60 tokens" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Play context history" })).toBeEnabled();
        expect(screen.getByText("Waiting for answer")).toBeInTheDocument();
        const sidebar = screen.getByTestId("context-sidebar");
        let finishExit!: () => void;
        const finished = new Promise<void>((resolve) => { finishExit = resolve; });
        Object.defineProperty(sidebar, "getAnimations", { value: () => [{ finished }] });
        fireEvent.click(trigger);
        expect(screen.getByTestId("context-sidebar")).toBe(sidebar);
        expect(sidebar).toHaveAttribute("data-closing");
        expect(footer).toContainElement(input);
        expect(input).toHaveValue("Preserve this draft");
        await act(async () => finishExit());
        await waitFor(() => expect(screen.queryByTestId("context-sidebar")).not.toBeInTheDocument());
        view.unmount();
      } finally {
        footer.remove();
      }
      await resetThreadSubtest();
    }

    for (const newReply of [false, true]) {
      const client = makeClient();
      const messages: UIMessage[] = [
        {
          id: "old", role: "assistant", content: "Before compact", createdAt: 1_000,
          contextWindowTokens: 1_000_000, usage: { context_tokens: 170_000 },
          roundUsages: [{ prompt_tokens: 170_000 }],
        },
        {
          id: "compact", role: "assistant", kind: "compaction", content: "", createdAt: 2_000,
          compaction: { id: "compact", phase: "succeeded" },
        },
      ];
      if (newReply) messages.push({
        id: "new", role: "assistant", content: "After compact", createdAt: 3_000,
        contextWindowTokens: 1_000_000, usage: { context_tokens: 20_700 },
      });
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(
        String(input).includes("websocket%3Acompact-usage/webui-thread")
          ? httpJson({ schemaVersion: 3, messages })
          : { ok: false, status: 404, json: async () => ({}) },
      )));
      render(wrap(client, <ThreadShell
        session={session("compact-usage")} title="Compact usage" onToggleSidebar={() => {}}
        settingsSnapshot={modelSettings("test-model", "deepseek")}
      />));
      await screen.findByText("Before compact");
      const trigger = await screen.findByTestId("composer-context-usage");
      if (newReply) {
        expect(trigger).toHaveAccessibleName("Context 2%. Open context usage");
        expect(screen.getByTestId("composer-context-meter")).toBeInTheDocument();
      } else {
        expect(trigger).toHaveAccessibleName("Open context usage");
        expect(screen.queryByTestId("composer-context-meter")).not.toBeInTheDocument();
      }
      await resetThreadSubtest();
    }
  });

  it("keeps the composer mounted through the active pane's 320ms file exit and restores its original portal", async () => {
    const client = makeClient();
    const files = new FilePreviewStore();
    const chat = session("preview-exit");
    const footer = document.createElement("div");
    document.body.append(footer);
    const shell = (active: boolean) => wrap(client, <ThreadShell
      composerPortalTarget={footer} session={chat} title="Preview" onToggleSidebar={() => {}}
      filePreviewStore={files} headerActive={active} settingsSnapshot={modelSettings("test-model", "deepseek")}
    />);
    const view = render(shell(false));
    try {
      const input = await screen.findByRole("textbox");
      expect(footer).toContainElement(input);
      act(() => files.open(chat.key, "report.txt"));
      const panel = await screen.findByTestId("preview-pane");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(files.get(chat.key).activeId).toBe("file:report.txt");
      view.rerender(shell(true));
      vi.useFakeTimers();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(files.get(chat.key).activeId).toBeNull();
      act(() => vi.advanceTimersByTime(319));
      expect(screen.getByTestId("preview-pane")).toBe(panel);
      expect(footer).not.toContainElement(input);
      act(() => vi.advanceTimersByTime(1));
      expect(panel).not.toBeInTheDocument();
      expect(footer).toContainElement(input);
    } finally {
      vi.useRealTimers();
      view.unmount();
      footer.remove();
    }
  });

  it("switches context in the same side slot unless multiple panes are visible", async () => {
    for (const multiplePanes of [false, true]) {
      const geometry = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        const bottom = this.classList.contains("thread-preview-layout") ? 900
          : this.classList.contains("thread-composer-surface") && this.isConnected ? 880 : 0;
        return DOMRect.fromRect({ x: 0, y: 0, width: 1000, height: bottom });
      });
      const client = makeClient();
      const envelope = { chat_id: "live-usage", turn_id: "live-turn" };
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(
        String(input).includes("websocket%3Alive-usage/webui-thread")
          ? httpJson({ schemaVersion: 3, projection: "events", active_turn_id: "live-turn", has_pending_tool_calls: true,
              events: [{ ...envelope, event: "user_message", text: "Waiting for answer", starts_turn: true, turn_seq: 0 }] })
          : { ok: false, status: 404, json: async () => ({}) },
      )));
      const footer = document.createElement("div");
      document.body.append(footer);
      try {
        const view = render(wrap(client, <ThreadShell
          composerPortalTarget={footer} multiplePanes={multiplePanes}
          session={session("live-usage")} title="Live usage" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")}
        />));
        await screen.findByText("Waiting for answer");
        act(() => client._emitChat("live-usage", { ...envelope, event: "model_request", request_id: "first", run_id: "run",
          phase: "completed", sequence: 1, turn_seq: 1, context_window_tokens: 1000,
          usage: { prompt_tokens: 100, completion_tokens: 10, context_tokens: 100, request_count: 1 },
          round_usages: [{ prompt_tokens: 100, completion_tokens: 10 }],
          context_graph: { nodes: [{ path: "/first.md", name: "first.md", state: "loaded", tokens: 40 }], edges: [] },
        }));
        const trigger = await screen.findByTestId("composer-context-usage");
        const input = screen.getByRole("textbox");
        expect(footer).toContainElement(input);
        const host = document.querySelector(".thread-preview-layout")!;
        Object.defineProperty(host, "clientWidth", { value: 1000 });
        fireEvent(window, new Event("resize"));
        fireEvent.click(trigger);
        expect(await screen.findByRole("button", { name: "/first.md, Loaded, About 40 tokens" })).toBeInTheDocument();
        if (!multiplePanes) {
          expect((host as HTMLElement).style.getPropertyValue("--sidebar-bottom-inset")).toBe("20px");
        } else {
          expect(footer).toContainElement(input);
        }
        const sidebar = screen.getByTestId("context-sidebar");
        await act(async () => view.rerender(wrap(client, <ThreadShell
          composerPortalTarget={footer} multiplePanes={multiplePanes}
          session={session("other-usage")} title="Other usage" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")}
        />)));
        expect(screen.queryByRole("button", { name: "/first.md, Loaded, About 40 tokens" })).not.toBeInTheDocument();
        if (!multiplePanes) {
          expect(screen.getByTestId("context-sidebar")).toBe(sidebar);
          expect(screen.getByRole("progressbar", { name: "Context" })).not.toHaveAttribute("aria-valuenow");
          expect((host as HTMLElement).style.getPropertyValue("--sidebar-bottom-inset")).toBe("20px");
        }
        act(() => client._emitChat("other-usage", {
          event: "model_request", chat_id: "other-usage", turn_id: "other-turn", request_id: "other", run_id: "other-run",
          phase: "completed", sequence: 1, turn_seq: 1, context_window_tokens: 1000,
          usage: { prompt_tokens: 200, context_tokens: 200 },
          request_usage: { prompt_tokens: 200, context_tokens: 200 },
          context_graph: { nodes: [{ path: "/other.md", name: "other.md", state: "loaded", tokens: 60 }], edges: [] },
        }));
        const newInput = screen.getByRole("textbox");
        expect(newInput).not.toBe(input);
        if (multiplePanes) {
          await waitFor(() => expect(screen.queryByTestId("context-sidebar")).not.toBeInTheDocument());
          expect(host).not.toHaveAttribute("data-preview-open");
          expect(footer).toContainElement(newInput);
          fireEvent.click(screen.getByTestId("composer-context-usage"));
        } else {
          expect(screen.getByTestId("context-sidebar")).toBe(sidebar);
        }
        expect(await screen.findByRole("button", { name: "/other.md, Loaded, About 60 tokens" })).toBeInTheDocument();
        expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "20");
        if (multiplePanes) {
          expect(footer).toContainElement(newInput);
        } else {
          expect((host as HTMLElement).style.getPropertyValue("--sidebar-bottom-inset")).toBe("20px");
          expect(host.querySelector(".thread-conversation")).toContainElement(newInput);
        }
        fireEvent.click(screen.getByTestId("composer-context-usage"));
        await waitFor(() => expect(screen.queryByTestId("context-sidebar")).not.toBeInTheDocument());
        await act(async () => view.rerender(wrap(client, <ThreadShell
          composerPortalTarget={footer} multiplePanes={multiplePanes}
          session={session("live-usage")} title="Live usage" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")}
        />)));
        expect(host).not.toHaveAttribute("data-preview-open");
        expect(screen.queryByTestId("context-sidebar")).not.toBeInTheDocument();
        view.unmount();
      } finally {
        footer.remove();
        geometry.mockRestore();
      }
      await resetThreadSubtest();
    }
  });

  it("moves session handles into split panes and keeps unreadable inferred/explicit file references non-interactive", async () => {
    {
      const client = makeClient();
      const portal = document.createElement("div");
      document.body.append(portal);
      try {
        const activeSession = {
          ...session("pane-handle"),
          handle: { id: "handle_11111111111111111111111111111111", name: "soro" },
        };
        const { unmount } = render(wrap(client, <ThreadShell
          session={activeSession} title="Single pane" onToggleSidebar={() => {}}
          hideHeaderTitle headerPortalTarget={portal}
        />));
        expect(within(portal).queryByText("@soro")).not.toBeInTheDocument();
        expect(screen.queryByLabelText("Session @soro")).not.toBeInTheDocument();
        unmount();

        const splitView = render(wrap(client, <ThreadShell
          session={activeSession} title="Split pane" onToggleSidebar={() => {}}
          hideHeaderTitle multiplePanes headerPortalTarget={portal}
        />));
        expect(screen.getByLabelText("Session @soro")).toHaveTextContent(/^@soro$/);
        expect(within(portal).queryByText("@soro")).not.toBeInTheDocument();
        splitView.unmount();
      } finally {
        portal.remove();
      }
      await resetThreadSubtest();
    }

    await preloadMarkdownText();
    for (const { kind, content, path } of [
      { kind: "inferred", content: "Unreadable file: `prompts/dream.md`", path: "prompts/dream.md" },
      { kind: "explicit", content: "[Python code](／home/example/workspace/model_check.py)", path: "／home/example/workspace/model_check.py" },
    ]) {
      const client = makeClient();
      let resolveProbe!: (value: Response) => void;
      const probe = new Promise<Response>((resolve) => { resolveProbe = resolve; });
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("websocket%3Apreview-error/webui-thread")) {
          return Promise.resolve(httpJson(transcriptFromSimpleMessages([{ role: "assistant", content }])));
        }
        if (url.includes("websocket%3Apreview-error/file-preview?")) return probe;
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      });
      vi.stubGlobal("fetch", fetchMock);
      render(wrap(client, <ThreadShell session={session("preview-error")} title="Preview error" onToggleSidebar={() => {}} />));
      const reference = await screen.findByTestId("inline-file-path");
      await waitFor(() => expect(fetchMock, kind).toHaveBeenCalledWith(
        expect.stringContaining(`file-preview?path=${encodeURIComponent(path)}&probe=1`),
        expect.anything(),
      ));
      await act(async () => {
        resolveProbe({ ok: false, status: 500, text: async () => "failed to read file", json: async () => ({}) } as Response);
        await probe;
        await Promise.resolve();
      });
      expect(reference, kind).not.toHaveAttribute("role");
      expect(reference, kind).not.toHaveAttribute("tabindex");
      fireEvent.click(reference);
      expect(screen.queryByText("failed to read file"), kind).not.toBeInTheDocument();
      await resetThreadSubtest();
    }
  });
});

describe("ThreadShell", () => {
  async function changeOptions() {
    fireEvent.click(await screen.findByRole("button", { name: "Default" }));
    fireEvent.click(screen.getByRole("option", { selected: true }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High (Deep)" }));
    fireEvent.click(screen.getByRole("button", { name: "Fast" }));
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Switch model" }), { key: "Escape" });
  }

  beforeEach(setupThreadShell);

  it("manages model option choices locally, migrates landing selections, and applies current options to queued prompts", async () => {
    {
      localStorage.clear();
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("model-options")} title="Options" onToggleSidebar={() => {}}
        settingsSnapshot={optionsSettings()} />, null, "tok", ["webui.model-options.v1"]));
      await changeOptions();
      expect(client.sendMessage).not.toHaveBeenCalled();
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "selected options" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(client.sendMessage).toHaveBeenCalledWith("model-options", "selected options", undefined,
        expect.objectContaining({ modelOptions: { reasoning_effort: "high", codex_fast_mode: false } })));
      fireEvent.click(screen.getByRole("button", { name: "Default" }));
      fireEvent.click(await screen.findByRole("option", { name: "fast" }));
      fireEvent.click(await screen.findByRole("button", { name: "fast" }));
      expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Light");
      expect(screen.getByRole("button", { name: "Fast" })).toHaveAttribute("aria-pressed", "true");
      expect(client.sendSystemCommand).toHaveBeenCalledWith("model-options", "/model fast");
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      await resetThreadSubtest();
    }

    {
      localStorage.clear();
      const client = makeClient();
      const settings = optionsSettings();
      const view = (currentSession: ReturnType<typeof session> | null) => wrap(client, <ThreadShell session={currentSession}
        title="Options" onToggleSidebar={() => {}} settingsSnapshot={settings} onCreateChat={async () => "options-created"} />,
      null, "tok", ["webui.model-options.v1"]);
      const rendered = render(view(null));
      await changeOptions();
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "first selection" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await act(async () => {});
      rendered.rerender(view(session("options-created")));
      await waitFor(() => expect(client.sendMessage).toHaveBeenCalledWith("options-created", "first selection", undefined,
        expect.objectContaining({ modelOptions: { reasoning_effort: "high", codex_fast_mode: false } })));
      fireEvent.click(await screen.findByRole("button", { name: "Default" }));
      expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Deep");
      expect(screen.getByRole("button", { name: "Fast" })).toHaveAttribute("aria-pressed", "false");
      await resetThreadSubtest();
    }

    localStorage.clear();
    const client = makeClient();
    const chatId = "options-queue";
    render(wrap(client, <ThreadShell session={session(chatId)} title="Options" onToggleSidebar={() => {}}
      settingsSnapshot={optionsSettings()} />, null, "tok", ["webui.model-options.v1"]));
    await screen.findByLabelText("Message input");
    act(() => client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: "owner", status: "running", started_at: 1_000 }));
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "queued options" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Delete message" }));
    expect(client.sendMessage).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "queued options again" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await changeOptions();
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    fireEvent.change(input, { target: { value: "edited options" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(client.sendMessage).toHaveBeenCalledWith(chatId, "edited options", undefined,
      expect.objectContaining({ modelOptions: { reasoning_effort: "high", codex_fast_mode: false } })));
  });

  it("allows copying an automation reply before turn_end, keeps title static, and waits for parent settings with failure retry", async () => {
    {
      const client = makeClient();
      vi.mocked(fetch).mockImplementation(async (input) => (
        String(input).includes("websocket%3Aassistant-only-actions/webui-thread")
          ? httpJson(transcriptFromSimpleMessages([
              { role: "assistant", content: "old automation", turnId: "turn-old" },
            ]))
          : { ok: false, status: 404, json: async () => ({}) }
      ) as Response);
      render(wrap(client, <ThreadShell session={session("assistant-only-actions")} title="Assistant-only actions" onToggleSidebar={() => {}} />));
      const oldActions = await findSideActions("old automation");
      expect(within(oldActions).getByRole("button", { name: "Copy" })).toBeInTheDocument();
      const turnId = "turn-automation";
      act(() => client._emitChat("assistant-only-actions", {
        event: "goal_status", chat_id: "assistant-only-actions", status: "running", started_at: Date.now() / 1000, turn_id: turnId,
      }));
      expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(1);
      act(() => client._emitChat("assistant-only-actions", {
        event: "message", chat_id: "assistant-only-actions", text: "new automation", turn_id: turnId,
      }));
      const activeActions = await findSideActions("new automation");
      expect(within(activeActions).getByRole("button", { name: "Copy" })).toBeInTheDocument();
      act(() => client._emitChat("assistant-only-actions", {
        event: "turn_end", chat_id: "assistant-only-actions", turn_id: turnId,
      }));
      await waitFor(() => expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(2));
      const newActions = await findSideActions("new automation");
      expect(within(newActions).getByRole("button", { name: "Copy" })).toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("chat-title")} title="Important conversation" onToggleSidebar={() => {}} />));
      const header = within(screen.getByTestId("thread-header"));
      await waitFor(() => expect(header.getByText("Important conversation")).toBeInTheDocument());
      fireEvent.click(header.getByText("Important conversation"));
      expect(header.getByText("Important conversation")).toBeVisible();
      await resetThreadSubtest();
    }

    for (const success of [true, false]) {
      const client = makeClient();
      const settings = modelSettings("deepseek-v4-pro", "deepseek");
      const settingsRequest = vi.fn(() => Promise.resolve(httpJson(settings)));
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => (
        String(input).endsWith("/api/settings") ? settingsRequest() : Promise.resolve(httpJson({}))
      )));
      const view = (loading: boolean, snapshot: SettingsPayload | null) => wrap(
        client,
        <ThreadShell session={null} title="New topic" onToggleSidebar={() => {}}
          settingsLoading={loading} settingsSnapshot={snapshot} />,
      );
      const { rerender } = render(view(true, null));
      await act(async () => {});
      expect(settingsRequest, String(success)).not.toHaveBeenCalled();
      rerender(view(false, success ? settings : null));
      expect(await screen.findByTestId("composer-model-logo-deepseek"), String(success)).toBeInTheDocument();
      expect(settingsRequest, String(success)).toHaveBeenCalledTimes(success ? 0 : 1);
      await resetThreadSubtest();
    }
  });

  it("updates composer model logo, keeps model/provider synced, and resolves active, stale-renamed, and auto session presets", async () => {
    {
      const client = makeClient();
      const { rerender } = render(wrap(client, <ThreadShell session={session("model-logo")} title="Model logo"
        onToggleSidebar={() => {}} settingsSnapshot={modelSettings("deepseek-v4-pro", "deepseek")} />, "deepseek-v4-pro"));
      expect(await screen.findByTestId("composer-model-logo-deepseek")).toBeInTheDocument();
      await act(async () => {
        rerender(wrap(client, <ThreadShell session={session("model-logo")} title="Model logo"
          onToggleSidebar={() => {}} settingsSnapshot={modelSettings("openai-codex/gpt-5.5", "openai_codex")} />, "openai-codex/gpt-5.5"));
      });
      expect(await screen.findByTestId("composer-model-logo-openai_codex")).toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      render(wrap(makeClient(), <ThreadShell session={session("model-settings-sync")} title="Model settings sync"
        onToggleSidebar={() => {}} settingsSnapshot={modelSettings("openai-codex/gpt-5.5", "openai_codex")} />, "ling/ling-3.0-flash"));
      expect(await screen.findByTestId("composer-model-logo-openai_codex")).toBeInTheDocument();
      expect(screen.getByText("Default")).toBeInTheDocument();
      expect(screen.queryByText("ling-3.0-flash")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      render(wrap(makeClient(), <ThreadShell session={session("chat-fast", "fast")} title="Fast session"
        onToggleSidebar={() => {}} settingsSnapshot={settingsWithFastPreset()} />, "deepseek-v4-pro"));
      fireEvent.focus(await screen.findByLabelText("fast"));
      expect(await screen.findByRole("tooltip")).toHaveTextContent("fast gpt-5.5 OpenAI Codex");
      fireEvent.blur(screen.getByLabelText("fast"));
      expect(screen.queryByLabelText("Default")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      const settings = settingsWithFastPreset();
      settings.agent.model_preset = "fast";
      settings.model_presets = settings.model_presets.map((preset) => ({ ...preset, active: preset.name === "fast" }));
      render(wrap(makeClient(), <ThreadShell session={session("renamed-preset", "old-fast")} title="Renamed preset"
        onToggleSidebar={() => {}} settingsSnapshot={settings} />, "openai-codex/gpt-5.5"));
      fireEvent.focus(await screen.findByLabelText("fast"));
      expect(await screen.findByRole("tooltip")).toHaveTextContent("fast gpt-5.5 OpenAI Codex");
      fireEvent.blur(screen.getByLabelText("fast"));
      expect(screen.queryByRole("button", { name: "Set up model" })).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    const settings = modelSettings("deepseek-v4-pro", "deepseek");
    settings.providers.push({ name: "companyproxy", label: "Company Proxy", configured: true });
    settings.model_presets.push({
      ...settings.model_presets[0]!,
      name: "fast", active: false, is_default: false,
      model: "companyproxy/gpt-4", provider: "auto", resolved_provider: "companyproxy",
    });
    render(wrap(makeClient(), <ThreadShell session={session("chat-auto", "fast")} title="Auto provider session"
      onToggleSidebar={() => {}} settingsSnapshot={settings} />, "deepseek-v4-pro"));
    fireEvent.focus(await screen.findByLabelText("fast"));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("fast gpt-4 Company Proxy");
    fireEvent.blur(screen.getByLabelText("fast"));
    expect(screen.queryByRole("button", { name: "Set up model" })).not.toBeInTheDocument();
  });

  it("switches through every named preset while preserving call-order priority", async () => {
    const client = makeClient();
    const settings = settingsWithFastPreset();
    settings.model_presets.push({
      ...settings.model_presets.at(-1)!,
      name: "extra", model: "deepseek/extra", provider: "deepseek", active: false, is_default: false,
    });
    settings.model_call_order = ["fast"];
    const view = (preset: string, snapshot = settings) => wrap(client, (
      <ThreadShell session={session("preset-order", preset)} title="Preset order" onToggleSidebar={() => {}}
        onOpenModelSettings={vi.fn()} settingsSnapshot={snapshot} />
    ));
    const { rerender } = render(view("default"), { wrapper: ToastProvider });

    const badge = await screen.findByRole("button", { name: "Default" });
    expect(badge).toHaveTextContent("Default");
    let reject!: (error: Error) => void;
    client.sendSystemCommand.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    fireEvent.click(badge);
    fireEvent.click(await screen.findByRole("option", { name: /^fast\b/i }));
    expect(badge).toHaveAccessibleName("fast");
    expect(badge).toBeDisabled();
    await act(async () => reject(new Error("Preset unavailable")));
    const toast = await screen.findByRole("alert");
    expect(toast.closest("[data-toast-tone=error]")).not.toBeNull();
    expect(toast).toHaveTextContent("Preset unavailable");
    expect(badge).toHaveAccessibleName("Default");
    fireEvent.click(badge);
    fireEvent.click(await screen.findByRole("option", { name: /^fast\b/i }));

    expect(client.sendSystemCommand).toHaveBeenCalledWith("preset-order", "/model fast");
    expect(await screen.findByLabelText("fast", { selector: "button" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "fast" }));
    fireEvent.click(await screen.findByRole("option", { name: /^extra\b/i }));
    expect(client.sendSystemCommand).toHaveBeenLastCalledWith("preset-order", "/model extra");
    expect(await screen.findByRole("button", { name: "extra" })).toBeVisible();

    rerender(view("fast"));
    expect(await screen.findByLabelText("fast", { selector: "button" })).toBeInTheDocument();

    const removed = { ...settings, providers: settings.providers.filter(row => row.name !== "openai_codex") };
    rerender(view("extra", removed));
    fireEvent.click(await screen.findByRole("button", { name: "extra" }));
    expect(await screen.findByRole("option", { name: "fast" })).toHaveTextContent("Provider setup required");
    rerender(view("fast", removed));
    expect(await screen.findByRole("button", { name: "Set up model" })).toBeVisible();
  });

  it("attributes replies to fallback sources and handles dismissible fallback, reauth, and replay notices", async () => {
    {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("fallback-model")} title="Fallback model" onToggleSidebar={() => {}}
        settingsSnapshot={modelSettings("openai-codex/gpt-5.5", "openai_codex")} />, "openai-codex/gpt-5.5"));
      expect(await screen.findByText("Default")).toBeInTheDocument();
      const configuredLogo = await screen.findByTestId("composer-model-logo-openai_codex");
      const configuredBadge = configuredLogo.parentElement;
      expect(configuredBadge).not.toBeNull();
      expect(configuredBadge).toHaveClass("composer-model-badge");
      expect(configuredBadge).not.toHaveAttribute("data-fallback");
      act(() => {
        client._emitChat("fallback-model", {
          event: "turn_model_updated", chat_id: "fallback-model", model_name: "openai-codex/gpt-5.5", model_preset: "Default",
        });
      });
      expect(configuredBadge).not.toHaveAttribute("data-fallback");
      expect(screen.getByText("Default")).toBeInTheDocument();
      act(() => {
        client._emitChat("fallback-model", {
          event: "turn_model_updated", chat_id: "fallback-model", model_name: "deepseek/deepseek-chat", fallback: true,
        });
      });
      expect(screen.getByTestId("composer-model-logo-openai_codex").parentElement).toBe(configuredBadge);
      expect(screen.getByText("Default")).toBeInTheDocument();
      expect(screen.queryByTestId("composer-model-logo-deepseek")).not.toBeInTheDocument();
      expect(configuredBadge).not.toHaveAttribute("data-fallback");
      fireEvent.focus(screen.getByLabelText("Default"));
      expect(await screen.findByRole("tooltip")).toHaveTextContent("Default gpt-5.5 OpenAI Codex");
      fireEvent.blur(screen.getByLabelText("Default"));
      act(() => {
        client._emitChat("fallback-model", {
          event: "message", chat_id: "fallback-model", text: "Reply from the actual provider",
          response_sources: [{ provider: "deepseek", model: "deepseek-chat", preset: "backup", fallback: true }],
        });
        client._emitChat("fallback-model", { event: "turn_end", chat_id: "fallback-model" });
      });
      await waitFor(() => {
        expect(screen.getByTestId("composer-model-logo-openai_codex").parentElement).not.toHaveAttribute("data-fallback");
      });
      expect(screen.getByText("Default")).toBeInTheDocument();
      const actions = await findSideActions("Reply from the actual provider");
      const fallbackBadge = within(actions).getByRole("button", { name: /fallback model.*backup/i });
      expect(fallbackBadge).toBeVisible();
      expect(fallbackBadge).not.toHaveTextContent("backup");
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const openSettings = vi.fn();
      const settings = modelSettings("openai-codex/gpt-5.5", "openai_codex");
      const tree = (chatId: string) => wrap(client, <ThreadShell session={session(chatId)} title="Fallback notice"
        onToggleSidebar={() => {}} settingsSnapshot={settings} onOpenModelSettings={openSettings} />);
      const view = render(tree("notice-a"));
      await screen.findByTestId("composer-model-logo-openai_codex");
      const emit = (chatId: string, fallback: boolean) => act(() => client._emitChat(chatId, {
        event: "turn_model_updated", chat_id: chatId,
        model_name: fallback ? "xai-grok/grok-4.5" : "openai-codex/gpt-5.5", fallback,
      }));
      const notice = () => screen.queryByText("This response used a fallback model: xai-grok/grok-4.5.");
      emit("notice-b", true);
      emit("notice-a", false);
      expect(notice()).not.toBeInTheDocument();
      emit("notice-a", true);
      const banner = notice()!.closest(".toast-card") as HTMLElement;
      expect(banner).toBeVisible();
      expect(screen.getByTestId("composer-model-logo-openai_codex")).toBeInTheDocument();
      expect(banner.textContent).not.toMatch(/expired|sign in/i);
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "Keep my draft" } });
      fireEvent.click(within(banner).getByRole("button", { name: "Check model settings" }));
      expect(openSettings).toHaveBeenCalledTimes(1);
      fireEvent.click(within(banner).getByRole("button", { name: "Dismiss" }));
      expect(notice()).not.toBeInTheDocument();
      expect(input).toHaveValue("Keep my draft");
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      emit("notice-a", true);
      expect(notice()).not.toBeInTheDocument();
      emit("notice-a", false);
      emit("notice-a", true);
      expect(notice()).toBeVisible();
      view.rerender(tree("notice-b"));
      expect(notice()).not.toBeInTheDocument();
      emit("notice-a", true);
      expect(notice()).not.toBeInTheDocument();
      view.rerender(tree("notice-a"));
      await act(async () => {});
      expect(notice()).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const openSettings = vi.fn();
      render(wrap(client, <ThreadShell session={session("reauth")} title="Auth notice" onToggleSidebar={() => {}}
        onOpenModelSettings={openSettings} settingsSnapshot={modelSettings("openai-codex/gpt-5.5", "openai_codex")} />));
      await screen.findByTestId("composer-model-logo-openai_codex");
      const emit = (reauth_provider?: string) => act(() => client._emitChat("reauth", {
        event: "turn_model_updated", chat_id: "reauth", model_name: "xai-grok/grok-4.5", fallback: true, reauth_provider,
      }));
      emit();
      const generic = screen.getByText(/This response used a fallback model/).closest(".toast-card")!;
      fireEvent.click(within(generic as HTMLElement).getByRole("button", { name: "Dismiss" }));
      emit("openai_codex");
      const title = screen.getByText("OpenAI Codex authorization expired. Please sign in again.");
      expect(title).toBeVisible();
      expect(screen.getByText("A fallback model handled this response.")).toBeVisible();
      expect(screen.queryByText(/This response used a fallback model/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Open model settings" }));
      expect(openSettings).toHaveBeenCalledOnce();
      fireEvent.click(within(title.closest(".toast-card") as HTMLElement).getByRole("button", { name: "Dismiss" }));
      emit("openai_codex");
      emit();
      expect(screen.queryByText(/authorization expired/)).not.toBeInTheDocument();
      expect(screen.getByTestId("composer-model-logo-openai_codex")).toBeInTheDocument();
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      await resetThreadSubtest();
    }

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(
      String(input).includes("/webui-thread") ? httpJson({
        schemaVersion: 3,
        messages: [{ id: "old-reply", role: "assistant", content: "Previous reply", createdAt: 1_000,
          responseSources: [{ provider: "xai", model: "grok-4.5", preset: "backup", fallback: true }] }],
      }) : { ok: false, status: 404, json: async () => ({}) },
    )));
    render(wrap(makeClient(), <ThreadShell session={session("old-fallback")} title="History"
      onToggleSidebar={() => {}} settingsSnapshot={modelSettings("gpt-5.5", "openai_codex")} />));
    expect(await screen.findByText("Previous reply")).toBeInTheDocument();
    expect(screen.queryByText(/This response used a fallback model/)).not.toBeInTheDocument();
  });

  it("keeps model setup actionable without repeated tooltips and preserves drafts when opening settings", async () => {
    for (const hasHistory of [false, true]) {
      const client = makeClient();
      const settings = modelSettings("anthropic/claude-opus-4-5", "anthropic");
      settings.agent.has_api_key = false;
      settings.providers = [{ name: "anthropic", label: "Anthropic", configured: false }];
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Asetup-tooltip/webui-thread")) {
          return Promise.resolve(httpJson(transcriptFromSimpleMessages(
            hasHistory ? [{ role: "user", content: "Previous message" }] : [],
          )));
        }
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      const onOpenModelSettings = vi.fn();
      render(wrap(client, <ThreadShell session={session("setup-tooltip")} title="Setup tooltip" onToggleSidebar={() => {}}
        settingsSnapshot={settings} onOpenModelSettings={onOpenModelSettings} />, "anthropic/claude-opus-4-5"));
      if (hasHistory) {
        await screen.findByText("Previous message");
      } else {
        await waitFor(() => expect(screen.getByTestId("thread-welcome-layout")).toHaveAttribute("data-layout", "hero"));
      }
      const badge = screen.getByRole("button", { name: "Set up model" });
      fireEvent.focus(badge);
      expect(screen.queryByRole("tooltip"), String(hasHistory)).not.toBeInTheDocument();
      fireEvent.click(badge);
      expect(onOpenModelSettings, String(hasHistory)).toHaveBeenCalledTimes(1);
      expect(client.sendMessage, String(hasHistory)).not.toHaveBeenCalled();
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const settings = modelSettings("openai-codex/gpt-5.1-codex", "openai_codex");
      settings.agent.has_api_key = false;
      settings.providers = settings.providers.map((provider) =>
        provider.name === "openai_codex" ? { ...provider, auth_type: "oauth", configured: false } : provider,
      );
      settings.providers.push(
        { name: "xai_grok", label: "xAI Grok", auth_type: "oauth", configured: true },
        { name: "ollama", label: "Ollama", configured: true, api_base: "http://127.0.0.1:11434" },
      );
      const onOpenModelSettings = vi.fn();
      render(wrap(client, <ThreadShell session={session("unconfigured-model")} title="Unconfigured model" onToggleSidebar={() => {}}
        settingsSnapshot={settings} onOpenModelSettings={onOpenModelSettings} />, "openai-codex/gpt-5.1-codex"));
      const badge = await screen.findByRole("button", { name: "Set up model" });
      const input = screen.getByRole("textbox", { name: "Message input" });
      const send = screen.getByRole("button", { name: "Send message" });
      fireEvent.change(input, { target: { value: "hello" } });
      expect(send).toBeDisabled();
      fireEvent.click(send);
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      expect(within(input.closest("form")!).getByRole("status")).toHaveTextContent("Set up a model before sending.");
      expect(onOpenModelSettings).not.toHaveBeenCalled();
      expect(client.sendMessage).not.toHaveBeenCalled();
      fireEvent.click(badge);
      expect(onOpenModelSettings).toHaveBeenCalledTimes(1);
      expect(input).toHaveValue("hello");
    }
  });
});
