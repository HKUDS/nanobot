import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ThreadShell } from "@/components/thread/ThreadShell";
import { persistedCanonicalRunState } from "@/lib/canonical-run-snapshot";
import type { WebuiThreadPersistedPayload } from "@/lib/types";
import {
  makeClient,
  wrap,
  expectSendMessageWithTurn,
  session,
  resetThreadSubtest,
  setupThreadShell,
} from "./thread-shell-fixtures";
import { transcriptFromSimpleMessages, streamedThreadPayload, httpJson } from "./thread-shell-payloads";

function publishReconnectCompletion(
  client: ReturnType<typeof makeClient>,
  chatId: string,
  body: WebuiThreadPersistedPayload,
) {
  const generation = client.getRunGeneration(chatId);
  const { completedTurnIds, snapshot } = persistedCanonicalRunState(body);
  expect(client.canReconcileCanonicalCompletion(chatId, generation, completedTurnIds, snapshot)).toBe(true);
  // A mounted transcript takes over reconciliation from the recovery reader.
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
    // Adopts a completed canonical cache when reconnect revalidation returns 304.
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

    // Shows externally published completion before an older mounted reconnect read returns.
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

    // Refreshes after opening when mounted while the socket is reconnecting.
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
    // Converges after reconnecting before the first assistant delta.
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

    // Catches up the active answer and keeps its cursor when a resumed turn is still running.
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

    // Keeps active-run timing attached to the original turn after guidance.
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
    // Refreshes a running thread when the page returns to the foreground.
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

    // Does not refresh an idle thread for visibility notifications.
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

    // Retries a failed hydration when the page returns to the foreground.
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

    // Does not refetch thread history on turn_end.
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
