import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ThreadShell } from "@/components/thread/ThreadShell";
import {
  findSideActions,
  makeClient,
  wrap,
  expectSendMessageWithTurn,
  session,
  resetThreadSubtest,
  setupThreadShell,
} from "./thread-shell-fixtures";
import { transcriptFromSimpleMessages, streamedThreadPayload, httpJson } from "./thread-shell-payloads";

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("restores in-memory regular and temporary messages across navigation, highlights skill refs, and clears removed sessions", async () => {
    // Restores in-memory messages when switching away and back.
    {
      const client = makeClient();
      const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "persist me across tabs" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expectSendMessageWithTurn(client, "chat-a", "persist me across tabs"));
      expect(screen.getByText("persist me across tabs")).toBeInTheDocument();
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-b")} title="Chat chat-b" onToggleSidebar={() => {}} />)); });
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />)); });
      expect(screen.getByText("persist me across tabs")).toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Keeps temporary messages across navigation and drops them after clear.
    {
      const client = makeClient();
      const view = (chatId: string, temporary: boolean, temporaryChatIds: readonly string[]) => wrap(client, (
        <ThreadShell session={session(chatId)} title={temporary ? "Temporary chat" : "Regular chat"}
          temporary={temporary} temporaryChatIds={temporaryChatIds} onToggleSidebar={() => {}} />
      ));
      const retainedTemporaryChats = ["temporary-live"];
      const { rerender } = render(view("temporary-live", true, retainedTemporaryChats));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "keep this only in memory" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expectSendMessageWithTurn(client, "temporary-live", "keep this only in memory"));
      rerender(view("regular", false, retainedTemporaryChats));
      await waitFor(() => { expect(screen.queryByText("keep this only in memory")).not.toBeInTheDocument(); });
      rerender(view("temporary-live", true, retainedTemporaryChats));
      expect(screen.getByText("keep this only in memory")).toBeInTheDocument();
      rerender(view("temporary-cleared", true, ["temporary-cleared"]));
      await waitFor(() => { expect(screen.queryByText("keep this only in memory")).not.toBeInTheDocument(); });
      await resetThreadSubtest();
    }

    // Highlights sent skill references without skill metadata.
    {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("skill-reference")} title="Skill reference" onToggleSidebar={() => {}} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "Use $github for this" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expectSendMessageWithTurn(client, "skill-reference", "Use $github for this"));
      expect(screen.getByTestId("message-skill-reference-github")).toHaveTextContent(/^\$github$/);
      await resetThreadSubtest();
    }

    // Clears the old thread when the active session is removed.
    const client = makeClient();
    const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "delete me cleanly" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expectSendMessageWithTurn(client, "chat-a", "delete me cleanly"));
    expect(screen.getByText("delete me cleanly")).toBeInTheDocument();
    await act(async () => {
      rerender(wrap(client, <ThreadShell session={null} title="nanobot" onToggleSidebar={() => {}} />));
    });
    await waitFor(() => { expect(screen.queryByText("delete me cleanly")).not.toBeInTheDocument(); });
    expect(screen.getByRole("textbox")).toBeInTheDocument();
  });

  it("forks using global user index, prevents cross-chat optimistic caching, and preserves live replies/stop controls across navigation", async () => {
    // Forks assistant replies using global user message index rather than visible window index.
    {
      const client = makeClient();
      const onForkChat = vi.fn().mockResolvedValue("chat-fork");
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Along-chat/webui-thread")) {
          return httpJson({
            ...transcriptFromSimpleMessages([
              { role: "user", content: "question 100" },
              { role: "assistant", content: "answer 100" },
            ]),
            page: { before_cursor: "before-question-100", has_more_before: true, loaded_message_count: 2, user_message_offset: 100 },
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("long-chat")} title="Long chat" onToggleSidebar={() => {}} onForkChat={onForkChat} />));
      const actions = await findSideActions("answer 100");
      fireEvent.click(within(actions).getByRole("button", { name: "New chat from here" }));
      await waitFor(() => expect(onForkChat).toHaveBeenCalledWith("long-chat", 101));
      await resetThreadSubtest();
    }

    // Does not cache optimistic messages under the next chat during a session switch.
    {
      const client = makeClient();
      const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "only in chat a" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expectSendMessageWithTurn(client, "chat-a", "only in chat a"));
      expect(screen.getByText("only in chat a")).toBeInTheDocument();
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-b")} title="Chat chat-b" onToggleSidebar={() => {}} />)); });
      await waitFor(() => { expect(screen.queryByText("only in chat a")).not.toBeInTheDocument(); });
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />)); });
      expect(screen.getByText("only in chat a")).toBeInTheDocument();
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-b")} title="Chat chat-b" onToggleSidebar={() => {}} />)); });
      await waitFor(() => { expect(screen.queryByText("only in chat a")).not.toBeInTheDocument(); });
      await resetThreadSubtest();
    }

    // Keeps live assistant replies after visiting the blank new-chat page.
    {
      const client = makeClient();
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Achat-a/webui-thread")) {
          return httpJson(transcriptFromSimpleMessages([{ role: "user", content: "hello" }]));
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
      await act(async () => {
        client._emitChat("chat-a", { event: "message", chat_id: "chat-a", text: "live assistant reply" });
      });
      expect(screen.getByText("live assistant reply")).toBeInTheDocument();
      await act(async () => { rerender(wrap(client, <ThreadShell session={null} title="nanobot" onToggleSidebar={() => {}} />)); });
      expect(screen.queryByText("live assistant reply")).not.toBeInTheDocument();
      expect(screen.getByTestId("thread-welcome-layout")).toHaveAttribute("data-layout", "hero");
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />)); });
      await waitFor(() => expect(screen.getByText("live assistant reply")).toBeInTheDocument());
      await resetThreadSubtest();
    }

    // Restores the stop control when returning to a running chat.
    const client = makeClient();
    const view = (chatId: string) => wrap(client, <ThreadShell session={session(chatId)} title={`Chat ${chatId}`} onToggleSidebar={() => {}} />);
    const { rerender } = render(view("chat-a"));
    await act(async () => {
      client._emitChat("chat-a", {
        event: "goal_status", chat_id: "chat-a", turn_id: "running-chat-a-turn", status: "running", started_at: Date.now() / 1000,
      });
    });
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    await act(async () => { rerender(view("chat-b")); });
    expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
    await act(async () => { rerender(view("chat-a")); });
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
  });

  it("keeps live fork replies when canonical refresh omits an earlier answer and recovers truncated streams on reconnect", async () => {
    // Keeps live fork replies when canonical refresh is missing an earlier assistant answer.
    {
      const client = makeClient();
      let historyCalls = 0;
      let secondTurnId = "";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Achat-fork/webui-thread")) {
          historyCalls += 1;
          return httpJson(streamedThreadPayload("chat-fork", historyCalls === 1
            ? [{ role: "user", content: "first fork question", turnId: "first-fork-turn" }]
            : [
                { role: "user", content: "first fork question", turnId: "first-fork-turn" },
                { role: "user", content: "second fork question", turnId: secondTurnId },
              ]));
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("chat-fork")} title="Chat chat-fork" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("first fork question")).toBeInTheDocument());
      await act(async () => {
        client._emitChat("chat-fork", {
          event: "message", chat_id: "chat-fork", text: "first fork answer", turn_id: "first-fork-turn", turn_seq: 2,
        });
      });
      expect(screen.getByText("first fork answer")).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "second fork question" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expectSendMessageWithTurn(client, "chat-fork", "second fork question"));
      secondTurnId = client.sendMessage.mock.calls[0]?.[3]?.turnId ?? "";
      expect(secondTurnId).not.toBe("");
      expect(screen.getByText("second fork question")).toBeInTheDocument();
      await act(async () => { client._emitSessionUpdate("chat-fork"); });
      await waitFor(() => expect(historyCalls).toBe(2));
      const firstQuestion = screen.getByText("first fork question");
      const firstAnswer = screen.getByText("first fork answer");
      const secondQuestion = screen.getByText("second fork question");
      expect(firstQuestion.compareDocumentPosition(firstAnswer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(firstAnswer.compareDocumentPosition(secondQuestion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await resetThreadSubtest();
    }

    // Recovers a truncated streamed answer after reconnecting.
    const client = makeClient();
    const turnId = "resume-turn";
    const streamId = "resume-answer";
    let historyCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Aresume-chat/webui-thread")) {
        historyCalls += 1;
        return httpJson({
          ...streamedThreadPayload("resume-chat",
            historyCalls === 1
              ? [{ role: "user", content: "question", turnId }]
              : [
                  { role: "user", content: "question", turnId },
                  { role: "assistant", content: "partial answer completed while away", turnId, streamId },
                ],
            historyCalls === 1 ? [] : [turnId],
          ),
          has_pending_tool_calls: historyCalls === 1,
        });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(client, <ThreadShell session={session("resume-chat")} title="Resume chat" onToggleSidebar={() => {}} />));
    await waitFor(() => expect(screen.getByText("question")).toBeInTheDocument());
    act(() => {
      client._emitChat("resume-chat", { event: "goal_status", chat_id: "resume-chat", turn_id: turnId, status: "running", started_at: 1_700 });
      client._emitChat("resume-chat", { event: "delta", chat_id: "resume-chat", turn_id: turnId, turn_seq: 2, stream_id: streamId, text: "partial answer" });
    });
    await waitFor(() => expect(screen.getByText("partial answer")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    expect(historyCalls).toBe(1);
    act(() => client._emitStatus("reconnecting"));
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    act(() => client._emitStatus("open"));
    await waitFor(() => expect(historyCalls).toBe(2));
    await waitFor(() => expect(screen.getByText("partial answer completed while away")).toBeInTheDocument());
    expect(screen.queryByText("partial answer")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
  });

  it("adopts disjoint latest-window resets on update and on cached session return", async () => {
    {
      const client = makeClient();
      let historyCalls = 0;
      const canonicalTurnId = "turn-new-window";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Awindow-reset-chat/webui-thread")) {
          historyCalls += 1;
          return httpJson({
            ...transcriptFromSimpleMessages(historyCalls === 1
              ? [{ id: "expired-window-replay", role: "assistant", content: "row from the expired latest window", turnId: "turn-old-window" }]
              : [
                  { role: "user", content: "question in the new latest window", turnId: canonicalTurnId },
                  { id: "new-window-replay", role: "assistant", content: "answer in the new latest window", turnId: canonicalTurnId },
                ]),
            has_pending_tool_calls: false,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("window-reset-chat")} title="Window reset" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("row from the expired latest window")).toBeInTheDocument());
      act(() => client._emitSessionUpdate("window-reset-chat", "thread"));
      await waitFor(() => expect(screen.getByText("answer in the new latest window")).toBeInTheDocument());
      expect(screen.queryByText("row from the expired latest window")).not.toBeInTheDocument();
      expect(client.reconcileCanonicalCompletion).toHaveBeenCalledWith(
        "window-reset-chat", expect.any(Number), expect.arrayContaining([canonicalTurnId]),
        { observedTurnIds: [canonicalTurnId], hasPendingToolCalls: false, activeTurnId: null },
      );
      await resetThreadSubtest();
    }

    const client = makeClient();
    let chatACalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("websocket%3Alineage-chat-a/webui-thread")) {
        chatACalls += 1;
        return httpJson({
          ...transcriptFromSimpleMessages(chatACalls === 1
            ? [{ id: "old-lineage-replay", role: "assistant", content: "committed old lineage" }]
            : [{ id: "new-lineage-replay", role: "assistant", content: "disjoint new lineage" }]),
          has_pending_tool_calls: false,
        });
      }
      if (url.includes("websocket%3Alineage-chat-b/webui-thread")) {
        return httpJson(transcriptFromSimpleMessages([{ role: "assistant", content: "other lineage chat" }]));
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    const view = (chatId: string) => wrap(client, <ThreadShell session={session(chatId)} title={`Chat ${chatId}`} onToggleSidebar={() => {}} />);
    const { rerender } = render(view("lineage-chat-a"));
    await waitFor(() => expect(screen.getByText("committed old lineage")).toBeInTheDocument());
    rerender(view("lineage-chat-b"));
    await waitFor(() => expect(screen.getByText("other lineage chat")).toBeInTheDocument());
    rerender(view("lineage-chat-a"));
    await waitFor(() => expect(chatACalls).toBe(2));
    expect(await screen.findByText("disjoint new lineage")).toBeInTheDocument();
    expect(screen.queryByText("committed old lineage")).not.toBeInTheDocument();
    act(() => client._emitSessionUpdate("lineage-chat-a", "thread"));
    await waitFor(() => expect(chatACalls).toBe(3));
    await waitFor(() => expect(screen.getByText("disjoint new lineage")).toBeInTheDocument());
    expect(screen.queryByText("committed old lineage")).not.toBeInTheDocument();
  });

  it("protects durable post-request tails, commits empty resets for rejected turns, and reconciles once in StrictMode", async () => {
    // Does not reset away a durable UI tail that arrives after the request.
    {
      const client = makeClient();
      let historyCalls = 0;
      let resolveRefresh: ((value: ReturnType<typeof httpJson>) => void) | null = null;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (!String(input).includes("websocket%3Areset-tail-race/webui-thread")) {
          return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
        }
        historyCalls += 1;
        if (historyCalls === 1) {
          return Promise.resolve(httpJson(transcriptFromSimpleMessages([
            { id: "old-canonical-replay", role: "assistant", content: "old canonical row" },
          ])));
        }
        return new Promise((resolve) => { resolveRefresh = resolve; });
      }));
      render(wrap(client, <ThreadShell session={session("reset-tail-race")} title="Reset tail race" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("old canonical row")).toBeInTheDocument());
      act(() => client._emitSessionUpdate("reset-tail-race", "thread"));
      await waitFor(() => expect(historyCalls).toBe(2));
      act(() => {
        client._emitChat("reset-tail-race", {
          event: "message", chat_id: "reset-tail-race",
          text: "local durable row after request", turn_id: "durable-post-request-turn", turn_seq: 2,
        });
      });
      await waitFor(() => expect(screen.getByText("local durable row after request")).toBeInTheDocument());
      await act(async () => {
        resolveRefresh?.(httpJson({
          ...transcriptFromSimpleMessages([
            { id: "disjoint-canonical-replay", role: "assistant", content: "disjoint canonical reset row" },
          ]),
          has_pending_tool_calls: false,
        }));
        await Promise.resolve();
      });
      expect(screen.getByText("old canonical row")).toBeInTheDocument();
      expect(screen.getByText("local durable row after request")).toBeInTheDocument();
      expect(screen.queryByText("disjoint canonical reset row")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Safely commits an empty canonical reset for a rejected local turn.
    {
      const client = makeClient();
      let historyCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Aempty-reset-chat/webui-thread")) {
          historyCalls += 1;
          if (historyCalls > 1) return httpJson({
            schemaVersion: 3, projection: "events", events: [], completed_turn_ids: [], has_pending_tool_calls: false,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("empty-reset-chat")} title="Empty reset" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(historyCalls).toBe(1));
      const input = screen.getByRole("textbox", { name: "Message input" });
      fireEvent.change(input, { target: { value: "rejected local turn" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(screen.getByText("rejected local turn")).toBeInTheDocument());
      const rejectedTurnId = client.sendMessage.mock.calls[0]?.[3]?.turnId;
      expect(rejectedTurnId).toBeTruthy();
      act(() => client._emitError({
        kind: "turn_rejected", chatId: "empty-reset-chat", turnId: rejectedTurnId!, detail: "message_rejected",
      }));
      act(() => {
        client._emitError({
          kind: "turn_rejected", chatId: "empty-reset-chat",
          turnId: client.sendMessage.mock.calls[0][3]!.turnId!,
        });
        client._emitSessionUpdate("empty-reset-chat", "thread");
      });
      await waitFor(() => expect(historyCalls).toBe(2));
      await waitFor(() => expect(screen.queryByText("rejected local turn")).not.toBeInTheDocument());
      expect(client.reconcileCanonicalCompletion).toHaveBeenCalledWith(
        "empty-reset-chat", expect.any(Number), [],
        { observedTurnIds: [], hasPendingToolCalls: false, activeTurnId: null },
      );
      await resetThreadSubtest();
    }

    // Runs canonical reconciliation once when React StrictMode replays state calculations.
    const client = makeClient();
    const turnId = "turn-strict-canonical";
    let canonicalComplete = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Astrict-canonical/webui-thread")) {
        return httpJson({
          ...streamedThreadPayload("strict-canonical",
            canonicalComplete
              ? [
                  { role: "user", content: "strict question", turnId },
                  { role: "assistant", content: "strict canonical answer", turnId, streamId: "strict-answer" },
                ]
              : [{ role: "user", content: "strict question", turnId }],
            canonicalComplete ? [turnId] : [],
          ),
          has_pending_tool_calls: !canonicalComplete,
        });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(client, <StrictMode><ThreadShell session={session("strict-canonical")} title="Strict canonical" onToggleSidebar={() => {}} /></StrictMode>));
    await waitFor(() => expect(screen.getByText("strict question")).toBeInTheDocument());
    act(() => {
      client._emitChat("strict-canonical", {
        event: "goal_status", chat_id: "strict-canonical", status: "running", started_at: 2_100, turn_id: turnId,
      });
      client._emitChat("strict-canonical", {
        event: "delta", chat_id: "strict-canonical", text: "strict partial",
        turn_id: turnId, turn_seq: 2, stream_id: "strict-answer",
      });
    });
    await waitFor(() => expect(screen.getByText("strict partial")).toBeInTheDocument());
    client.reconcileCanonicalCompletion.mockClear();
    canonicalComplete = true;
    act(() => client._emitSessionUpdate("strict-canonical", "thread"));
    await waitFor(() => expect(screen.getByText("strict canonical answer")).toBeInTheDocument());
    expect(client.reconcileCanonicalCompletion).toHaveBeenCalledTimes(1);
    expect(client.canReconcileCanonicalCompletion).toHaveBeenCalled();
  });
});
