import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { useNanobotStream } from "@/hooks/useNanobotStream";
import { userPromptAnchors } from "@/components/thread/promptNavigation";
import { execSessionCommands } from "@/components/thread/activity/exec-session-model";
import { ThreadVisibilityContext } from "@/hooks/useThreadVisibility";
import { normalizeActivityTimeline } from "@/lib/activity-timeline";
import { composerUsageSnapshots } from "@/lib/model-request";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { ThreadTranscript } from "@/lib/thread-transcript";
import type { NanobotClient, StreamError } from "@/lib/nanobot-client";
import type {
  ConnectionStatus,
  InboundEvent,
  WebuiThreadPersistedPayload,
  UIMediaAttachment,
  UIMessage,
} from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";
import projectionFixture from "./fixtures/live-replay-event-projection.json";
import { createStreamClient } from "./stream-client";

const EMPTY_MESSAGES: UIMessage[] = [];

interface ProjectionFixtureCase {
  name: string;
  chat_id: string;
  initial_messages: UIMessage[];
  live_events: InboundEvent[];
  expected: Array<Record<string, unknown>>;
}

const PROJECTION_FIXTURE_CASES = (
  projectionFixture as unknown as { cases: ProjectionFixtureCase[] }
).cases;
const SEMANTIC_MESSAGE_FIELDS = [
  "role",
  "content",
  "kind",
  "traces",
  "toolEvents",
  "fileEdits",
  "images",
  "media",
  "cliApps",
  "mcpPresets",
  "sessionMentions",
  "reasoning",
  "latencyMs",
  "source",
  "responseSources",
  "turnId",
  "turnPhase",
  "turnSeq",
] as const satisfies ReadonlyArray<keyof UIMessage>;

function normalizeProjection(messages: UIMessage[]): Array<Record<string, unknown>> {
  const segmentAliases = new Map<string, string>();
  return messages.map((message) => {
    const row: Record<string, unknown> = {};
    for (const field of SEMANTIC_MESSAGE_FIELDS) {
      const value = message[field];
      if (value !== undefined && value !== null) row[field] = value;
    }
    if (message.activitySegmentId) {
      let alias = segmentAliases.get(message.activitySegmentId);
      if (!alias) {
        alias = `segment-${segmentAliases.size + 1}`;
        segmentAliases.set(message.activitySegmentId, alias);
      }
      row.activitySegmentId = alias;
    }
    return row;
  });
}

function fakeClient() {
  const { client: lifecycle, receive } = createStreamClient();
  const statusHandlers = new Set<(status: ConnectionStatus) => void>();
  const errorHandlers = new Set<(error: StreamError) => void>();
  const requestMutation = vi.fn().mockResolvedValue({});
  let status: ConnectionStatus = "open";

  return {
    client: {
      get status() { return status; },
      defaultChatId: null as string | null,
      onStatus(handler: (nextStatus: ConnectionStatus) => void) {
        statusHandlers.add(handler);
        handler(status);
        return () => statusHandlers.delete(handler);
      },
      onRunStatus: lifecycle.onRunStatus.bind(lifecycle),
      getRunState: lifecycle.getRunState.bind(lifecycle),
      getRunGeneration: lifecycle.getRunGeneration.bind(lifecycle),
      restorePendingRun: lifecycle.restorePendingRun.bind(lifecycle),
      getRunTurnId: lifecycle.getRunTurnId.bind(lifecycle),
      runStore: lifecycle.runStore,
      threadCache: lifecycle.threadCache,
      onRunCompletion: lifecycle.onRunCompletion.bind(lifecycle),
      onSessionUpdate: lifecycle.onSessionUpdate.bind(lifecycle),
      canReconcileCanonicalCompletion: lifecycle.canReconcileCanonicalCompletion.bind(lifecycle),
      reconcileCanonicalCompletion: lifecycle.reconcileCanonicalCompletion.bind(lifecycle),
      fenceCanonicalCompletedTurns: lifecycle.fenceCanonicalCompletedTurns.bind(lifecycle),
      stops: lifecycle.stops,
      clearGoalState: lifecycle.clearGoalState.bind(lifecycle),
      hasUnsettledRun: lifecycle.hasUnsettledRun.bind(lifecycle),
      onTranscript: lifecycle.onTranscript.bind(lifecycle),
      onTaskNotice: lifecycle.onTaskNotice.bind(lifecycle),
      readTurnReply: lifecycle.readTurnReply.bind(lifecycle),
      readTurnPrompt: lifecycle.readTurnPrompt.bind(lifecycle),
      onError(handler: (error: StreamError) => void) {
        errorHandlers.add(handler);
        return () => errorHandlers.delete(handler);
      },
      sendMessage: vi.fn(lifecycle.sendMessage.bind(lifecycle)),
      sendUserShellCommand: vi.fn(lifecycle.sendUserShellCommand.bind(lifecycle)),
      sendAttachments: vi.fn(async (...args: Parameters<NanobotClient["sendAttachments"]>) => {
        lifecycle.sendMessage(args[0], args[1], undefined, args[3]);
      }),
      requestMutation,
      finishRunLocally: vi.fn(lifecycle.finishRunLocally.bind(lifecycle)),
      newChat: vi.fn(), forkChat: vi.fn(), attach: vi.fn(),
      connect: vi.fn(), close: vi.fn(), updateUrl: vi.fn(),
    },
    emit(_chatId: string, event: InboundEvent) { receive(event); },
    emitStatus(nextStatus: ConnectionStatus) {
      status = nextStatus;
      statusHandlers.forEach((handler) => handler(status));
    },
    emitRunStatus(chatId: string, startedAt: number | null) {
      receive({ event: "goal_status", chat_id: chatId,
        status: startedAt === null ? "idle" : "running",
        ...(startedAt !== null ? { started_at: startedAt } : {}),
      });
    },
    emitError(error: StreamError) {
      if (error.chatId && error.turnId) receive({
        event: "error", chat_id: error.chatId, turn_id: error.turnId,
        detail: error.kind,
      });
      errorHandlers.forEach((handler) => handler(error));
    },
    setUnsettled(chatId: string, unsettled: boolean) {
      if (unsettled) lifecycle.sendMessage(chatId, "pending", undefined, { turnId: "pending-fixture" });
      else lifecycle.finishRunLocally(chatId);
    },
    requestMutation,
  };
}

function wrap(client: ReturnType<typeof fakeClient>["client"]) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <ClientProvider
        client={client as unknown as import("@/lib/nanobot-client").NanobotClient}
        token="tok"
      >
        {children}
      </ClientProvider>
    );
  };
}

async function flushStreamFrame() {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  });
}

function resetScenario() {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
}

function runSyncScenario(fn: () => void) {
  try {
    fn();
  } finally {
    resetScenario();
  }
}

async function runScenario(fn: () => void | Promise<void>) {
  try {
    await fn();
  } finally {
    resetScenario();
  }
}

describe("read observations", () => {
  it("waits for canonical final text when only turn_end arrives after reconnect", async () => {
    const fake = fakeClient();
    const chatId = "read-reconnect";
    const key = `websocket:${chatId}`;
    const oldPage: WebuiThreadPersistedPayload = {
      schemaVersion: 1, projection: "events", completed_turn_ids: ["old"],
      has_pending_tool_calls: false, active_turn_id: null,
      read_state: { generation: "read-generation", latest: 1, read: 1 }, read_cursor: 1,
      events: [
        { event: "user_message", chat_id: chatId, turn_id: "old", turn_seq: 0, starts_turn: true, text: "Old request" },
        { event: "message", chat_id: chatId, turn_id: "old", turn_seq: 1, text: "Old answer" },
        { event: "turn_end", chat_id: chatId, turn_id: "old", turn_seq: 2 },
      ],
    };
    const start: InboundEvent = {
      event: "user_message", chat_id: chatId, turn_id: "new", turn_seq: 0,
      starts_turn: true, text: "New request",
    };
    const partial: InboundEvent = {
      event: "stream_end", chat_id: chatId, turn_id: "new", turn_seq: 2,
      stream_id: "answer", text: "Partial ", resuming: true, merge_next: true,
    };
    const end: InboundEvent = {
      event: "turn_end", chat_id: chatId, turn_id: "new", turn_seq: 5,
      read_state: { generation: "read-generation", latest: 2, read: 1 }, read_cursor: 2,
    };
    const finalPage: WebuiThreadPersistedPayload = {
      ...oldPage, completed_turn_ids: ["old", "new"], read_state: end.read_state, read_cursor: 2,
      events: [...oldPage.events, start, partial,
        { event: "stream_end", chat_id: chatId, turn_id: "new", turn_seq: 4, stream_id: "answer", text: "Partial final answer" },
        end,
      ],
    };
    const reads: Array<{ resolve: (response: Response) => void }> = [];
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(oldPage)))
      .mockImplementation(() => new Promise<Response>((resolve) => { reads.push({ resolve }); }));
    const initial = projectThreadEvents(oldPage.events);
    const hook = renderHook(() => useNanobotStream(chatId, initial, false,
      undefined, undefined, [], { key }), { wrapper: wrap(fake.client) });
    try {
      await act(async () => {});
      expect(hook.result.current.readObservation?.cursor).toBe(1);
      act(() => {
        fake.emit(chatId, start);
        fake.emit(chatId, { event: "delta", chat_id: chatId, turn_id: "new", turn_seq: 1, stream_id: "answer", text: "Partial " });
        fake.emit(chatId, partial);
        fake.emitStatus("reconnecting");
        fake.emitStatus("open");
        hook.result.current.refreshHistory();
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      act(() => fake.emit(chatId, end));
      expect(hook.result.current.messages.at(-1)?.content).toBe("Partial ");
      expect(hook.result.current.readObservation).toEqual({ generation: "read-generation", cursor: 1 });
      await act(async () => {});
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await act(async () => { reads.at(-1)!.resolve(new Response(JSON.stringify(finalPage))); });
      expect(hook.result.current.messages.at(-1)?.content).toBe("Partial final answer");
      expect(hook.result.current.readObservation).toEqual({ generation: "read-generation", cursor: 2 });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      hook.unmount();
      fetchMock.mockRestore();
      fake.client.threadCache.delete(key);
    }
  });

  it("observes continuously delivered local and broadcast turns without another HTTP body read", async () => {
    const fake = fakeClient();
    const chatId = "read-continuous";
    const key = `websocket:${chatId}`;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      schemaVersion: 1, projection: "events", events: [],
      completed_turn_ids: [], has_pending_tool_calls: false, active_turn_id: null,
    })));
    const hook = renderHook(() => useNanobotStream(chatId, EMPTY_MESSAGES, false,
      undefined, undefined, [], { key }), { wrapper: wrap(fake.client) });
    try {
      await act(async () => {});
      let turnId!: string;
      act(() => { turnId = hook.result.current.send("Local request")!.turnId; });
      act(() => {
        fake.emit(chatId, { event: "delta", chat_id: chatId, turn_id: turnId, turn_seq: 1, stream_id: "answer", text: "Local answer" });
        fake.emit(chatId, { event: "stream_end", chat_id: chatId, turn_id: turnId, turn_seq: 2, stream_id: "answer" });
        fake.emit(chatId, { event: "turn_end", chat_id: chatId, turn_id: turnId, turn_seq: 3,
          read_state: { generation: "continuous-generation", latest: 1, read: 0 }, read_cursor: 1 });
      });
      expect(hook.result.current.messages.at(-1)?.content).toBe("Local answer");
      expect(hook.result.current.readObservation?.cursor).toBe(1);
      act(() => {
        fake.emit(chatId, { event: "user_message", chat_id: chatId, turn_id: "broadcast", turn_seq: 0, starts_turn: true, text: "Remote request" });
        fake.emit(chatId, { event: "message", chat_id: chatId, turn_id: "broadcast", turn_seq: 1, text: "Remote answer" });
        fake.emit(chatId, { event: "turn_end", chat_id: chatId, turn_id: "broadcast", turn_seq: 2,
          read_state: { generation: "continuous-generation", latest: 2, read: 0 }, read_cursor: 2 });
      });
      expect(hook.result.current.messages.at(-1)?.content).toBe("Remote answer");
      expect(hook.result.current.readObservation).toEqual({ generation: "continuous-generation", cursor: 2 });
      await act(async () => {});
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      hook.unmount();
      fetchMock.mockRestore();
      fake.client.threadCache.delete(key);
    }
  });
});

describe("useNanobotStream", () => {
  it("refreshes an edited transcript without losing live replies received before the read completes", async () => {
    const { client, receive } = createStreamClient();
    const cache = new ThreadMessageCache(() => false);
    const chat_id = "edited";
    const page = { before_cursor: "earlier", has_more_before: true, user_message_offset: 4 };
    const thread = (id: string, text: string) => ({ schemaVersion: 3, projection: "events", page,
      events: [{ event: "user_message", chat_id, turn_id: id, starts_turn: true, turn_seq: 1, text }] });
    let resolveRead!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolveRead = resolve; });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(thread("old", "Original"))).mockReturnValue(pending));
    const wrapper = ({ children }: { children: ReactNode }) => <ClientProvider client={client} token="tok">{children}</ClientProvider>;
    const first = renderHook(() => useNanobotStream(chat_id, EMPTY_MESSAGES, false,
      undefined, undefined, [], { key: `websocket:${chat_id}`, cache }), { wrapper });
    try {
      await waitFor(() => expect(first.result.current.messages.map(row => row.content)).toEqual(["Original"]));
      act(() => {
        receive({ event: "delta", chat_id, turn_id: "old", stream_id: "old-answer", turn_seq: 2, text: "Discarded pending output" });
        receive({ event: "history_invalidated", chat_id });
        receive({ event: "delta", chat_id, turn_id: "new", stream_id: "new-answer", turn_seq: 2, text: "New reply" });
      });
      await flushStreamFrame();
      expect(first.result.current.messages.map(row => row.content)).toEqual(["New reply"]);
      act(() => {
        receive({ event: "user_message", chat_id, turn_id: "followup", starts_turn: true, turn_seq: 1, text: "Next question" });
        receive({ event: "delta", chat_id, turn_id: "followup", stream_id: "next", turn_seq: 2, text: "Next reply" });
      });
      await act(async () => resolveRead(Response.json(thread("new", "Edited"))));
      const expected = ["Edited", "New reply", "Next question", "Next reply"];
      expect(first.result.current.messages.map(row => row.content)).toEqual(expected);
      expect(first.result.current.history).toMatchObject({ beforeCursor: "earlier", userMessageOffset: 4 });
      first.unmount();
      expect(cache.get(`websocket:${chat_id}`)?.projection.messages.map(row => row.content)).toEqual(expected);
    } finally { vi.unstubAllGlobals(); }
  });

  it("updates the command source on exec results, not on streamed text, and scopes it to the chat", async () => {
    const fake = fakeClient();
    const initial: UIMessage[] = Array.from({ length: 500 }, (_, index) => ({
      id: `history-${index}`, role: "user", content: `Earlier ${index}`, createdAt: index,
    }));
    const { result, rerender } = renderHook(({ chat }: { chat: string }) => useNanobotStream(chat, initial), {
      wrapper: wrap(fake.client), initialProps: { chat: "chat-a" },
    });
    const id = "012345abcdef";
    const args = { command: "bun run test" };
    act(() => {
      fake.emit("chat-a", { event: "message", chat_id: "chat-a", turn_id: "turn", turn_seq: 1, kind: "tool_hint",
        text: `exec(${JSON.stringify(args)})`, tool_events: [{ name: "exec", call_id: "exec-1", phase: "start", arguments: args }] });
      fake.emit("chat-a", { event: "message", chat_id: "chat-a", turn_id: "turn", turn_seq: 2, kind: "tool_hint",
        text: `exec(${JSON.stringify(args)})`, tool_events: [{ name: "exec", call_id: "exec-1", phase: "end", arguments: args,
          result: `Process running. session_id: ${id}\nRuntime remaining: 100.0s\nElapsed: 1.0s\nInitial wait ended; session remains active.` }] });
    });
    const snapshot = result.current.execSourceMessages;
    expect(execSessionCommands(snapshot).get(id)).toBe("bun run test");
    act(() => {
      for (let index = 0; index < 100; index++) fake.emit("chat-a", {
        event: "delta", chat_id: "chat-a", turn_id: "turn", turn_seq: index + 3, stream_id: "answer", text: "x",
      });
    });
    await flushStreamFrame();
    expect(result.current.messages.at(-1)?.content).toBe("x".repeat(100));
    expect(result.current.execSourceMessages).toBe(snapshot);
    rerender({ chat: "chat-b" });
    expect(execSessionCommands(result.current.execSourceMessages).has(id)).toBe(false);
  });

  it("restores cached thread checkpoints across temporary/persistent streams, merge_next reasoning, pre-paint coalescing, and side-channel ownership", async () => {
    for (const temporary of [true, false]) {
      runSyncScenario(() => {
        const fake = fakeClient();
        const cache = new ThreadMessageCache(() => temporary);
        const options = { key: null, cache, temporary };
        const first = renderHook(() => useNanobotStream("checkpoint", EMPTY_MESSAGES, false,
          undefined, undefined, [], options), { wrapper: wrap(fake.client) });
        act(() => {
          fake.emit("checkpoint", { event: "delta", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 1, text: "First " });
        });
        first.unmount();
        const snapshot = cache.get("checkpoint")!;
        expect(snapshot.live, `temporary=${temporary}`).toHaveLength(temporary ? 0 : 1);
        expect(snapshot.projection.messages[0].content, `temporary=${temporary}`).toBe("First ");
        const restored = renderHook(() => useNanobotStream("checkpoint", EMPTY_MESSAGES, false,
          undefined, undefined, [], options), { wrapper: wrap(fake.client) });
        act(() => {
          fake.emit("checkpoint", { event: "stream_end", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 2, text: "First ", resuming: true, merge_next: true });
          fake.emit("checkpoint", { event: "delta", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 3, text: "last" });
          fake.emit("checkpoint", { event: "stream_end", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 4, text: "First last" });
        });
        expect(restored.result.current.messages[0].content, `temporary=${temporary}`).toBe("First last");
        restored.unmount();
        if (temporary) expect(cache.get("checkpoint")!.live).toEqual([]);
      });
    }

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("reload", EMPTY_MESSAGES), { wrapper: wrap(fake.client) });
      const wire = { chat_id: "reload", turn_id: "turn", stream_id: "primary" };
      const reasoning = { ...wire, event: "reasoning_delta" as const, turn_seq: 3, text_from_seq: 2, text: "thinking" };
      const answer = { ...wire, event: "delta" as const, turn_seq: 6, text_from_seq: 5, text: "one one" };
      act(() => {
        fake.emit("reload", reasoning);
        fake.emit("reload", reasoning);
      });
      expect(result.current.messages.at(-1)).toMatchObject({ reasoning: "thinking", reasoningStreaming: true });
      act(() => {
        fake.emit("reload", { ...wire, event: "reasoning_end", turn_seq: 4 });
        fake.emit("reload", { ...wire, event: "delta", turn_seq: 5, text: "one" });
        fake.emit("reload", answer);
        fake.emit("reload", answer);
      });
      expect(result.current.messages.at(-1)).toMatchObject({ content: "one one", isStreaming: true });
      act(() => {
        fake.emit("reload", { ...wire, event: "delta", turn_seq: 7, text: " two" });
        fake.emit("reload", { ...wire, event: "stream_end", turn_seq: 8, text_from_seq: 5 });
      });
      expect(result.current.messages.map((row) => row.content).join("")).toBe("one one two");
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const cache = new ThreadMessageCache(() => false);
      const first = renderHook(() => useNanobotStream("checkpoint", EMPTY_MESSAGES, false,
        undefined, undefined, [], { key: null, cache }), { wrapper: wrap(fake.client) });
      act(() => {
        fake.emit("checkpoint", { event: "delta", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 1, text: "First " });
        fake.emit("checkpoint", { event: "stream_end", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 2, text: "First ", resuming: true, merge_next: true });
        fake.emit("checkpoint", { event: "reasoning_delta", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 3, text: "Queued " });
      });
      first.unmount();
      const snapshot = cache.get("checkpoint")!;
      expect(snapshot.projection.messages[0].reasoning).toBe("Queued ");
      const restored = renderHook(() => useNanobotStream("checkpoint", EMPTY_MESSAGES, false,
        undefined, undefined, [], { key: null, cache }), { wrapper: wrap(fake.client) });
      act(() => {
        fake.emit("checkpoint", { event: "reasoning_delta", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 4, text: "Continue reasoning" });
        fake.emit("checkpoint", { event: "reasoning_end", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 5 });
        fake.emit("checkpoint", { event: "delta", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 6, text: "last" });
        fake.emit("checkpoint", { event: "stream_end", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 7, text: "First last" });
      });
      expect(restored.result.current.messages).toHaveLength(1);
      expect(restored.result.current.messages[0]).toMatchObject({
        content: "First last", reasoning: "Queued Continue reasoning", streamId: "answer", reasoningStreamId: "answer",
        projectionStartSeq: 1, turnSeq: 7,
      });
      expect(snapshot.projection.messages[0].content).toBe("First ");
      expect(snapshot.projection.messages[0].reasoning).toBe("Queued ");
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const cache = new ThreadMessageCache(() => false);
      const first = renderHook(() => useNanobotStream("checkpoint", EMPTY_MESSAGES, false,
        undefined, undefined, [], { key: null, cache }), { wrapper: wrap(fake.client) });
      act(() => {
        fake.emit("checkpoint", { event: "delta", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 1, text: "First " });
        fake.emit("checkpoint", { event: "delta", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 2, text: "last" });
      });
      expect(first.result.current.messages).toHaveLength(0);
      first.unmount();
      const snapshot = cache.get("checkpoint")!;
      expect(snapshot.projection.messages).toHaveLength(1);
      expect(snapshot.projection.messages[0]).toMatchObject({
        content: "First last", streamId: "answer", projectionStartSeq: 1, turnSeq: 2,
      });
      const restored = renderHook(() => useNanobotStream("checkpoint", EMPTY_MESSAGES, false,
        undefined, undefined, [], { key: null, cache }), { wrapper: wrap(fake.client) });
      act(() => {
        fake.emit("checkpoint", { event: "stream_end", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", turn_seq: 3, response_sources: [] });
      });
      expect(restored.result.current.messages[0]).toMatchObject({ projectionStartSeq: 1, turnSeq: 3 });
      expect(snapshot.projection.closedAssistantIds.size).toBe(0);
      expect(snapshot.projection.closedAnswerStreamIds.size).toBe(0);
      restored.unmount();
      const closed = cache.get("checkpoint")!.projection;
      expect(closed.closedAssistantIds.size).toBe(1);
      expect(closed.closedAnswerStreamIds.size).toBe(1);
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const cache = new ThreadMessageCache(() => false);
      const first = renderHook(() => useNanobotStream("checkpoint", EMPTY_MESSAGES, false,
        undefined, undefined, [], { key: null, cache }), { wrapper: wrap(fake.client) });
      act(() => {
        fake.emit("checkpoint", { event: "delta", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", text: "Active answer" });
      });
      await flushStreamFrame();
      act(() => { first.result.current.send("/model", undefined, { sideChannel: true }); });
      const commandTurn = fake.client.sendMessage.mock.calls.at(-1)![3]!.turnId!;
      first.unmount();
      const snapshot = cache.get("checkpoint")!;
      expect(snapshot.sideChannelTurnIds.has(commandTurn)).toBe(true);
      const restored = renderHook(() => useNanobotStream("checkpoint", EMPTY_MESSAGES, false,
        undefined, undefined, [], { key: null, cache }), { wrapper: wrap(fake.client) });
      act(() => {
        fake.emit("checkpoint", { event: "message", chat_id: "checkpoint", turn_id: commandTurn, text: "Current model" });
        fake.emit("checkpoint", { event: "delta", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer", text: " continued" });
        fake.emit("checkpoint", { event: "stream_end", chat_id: "checkpoint", turn_id: "turn", stream_id: "answer" });
      });
      expect(restored.result.current.messages.filter((message) => message.role === "assistant").map((message) => message.content))
        .toEqual(["Active answer continued", "Current model"]);
      expect(snapshot.sideChannelTurnIds.has(commandTurn)).toBe(true);
      restored.unmount();
      expect(cache.get("checkpoint")!.sideChannelTurnIds.has(commandTurn)).toBe(false);
    });
  });

  it("tracks invocation response_sources across streaming, recovery, completion, reload, and ambiguous merges", async () => {
    await runScenario(async () => {
      const fake = fakeClient();
      const a = { provider: "openai_codex", model: "gpt", preset: "writer", fallback: false };
      const b = { provider: "xai", model: "grok", preset: "reviewer", fallback: true };
      const { result, unmount } = renderHook(() => useNanobotStream("sources", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });
      act(() => fake.emit("sources", { event: "delta", chat_id: "sources", text: "First", response_sources: [a] }));
      await flushStreamFrame();
      expect(result.current.messages[0].responseSources).toEqual([a]);
      act(() => {
        fake.emit("sources", { event: "stream_end", chat_id: "sources", resuming: true, response_sources: [a] });
        fake.emit("sources", { event: "delta", chat_id: "sources", text: "Recovered", response_sources: [b] });
        fake.emit("sources", { event: "stream_end", chat_id: "sources", response_sources: [b] });
        fake.emit("sources", { event: "turn_end", chat_id: "sources" });
      });
      expect(result.current.messages.map(m => m.responseSources)).toEqual([[a], [b]]);
      const history = result.current.messages;
      unmount();
      const reloaded = renderHook(() => useNanobotStream("sources", history), { wrapper: wrap(fake.client) });
      expect(reloaded.result.current.messages.map(m => m.responseSources)).toEqual([[a], [b]]);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const a = { provider: "openai", model: "shared-model", preset: "primary", fallback: false };
      const b = { provider: "openai", model: "shared-model", preset: "backup", fallback: true };
      const { result } = renderHook(() => useNanobotStream("sources", EMPTY_MESSAGES), { wrapper: wrap(fake.client) });
      act(() => {
        fake.emit("sources", { event: "message", chat_id: "sources", text: "Complete", response_sources: [b] });
        fake.emit("sources", { event: "stream_end", chat_id: "sources", text: "Mixed", response_sources: [a, b], resuming: true, merge_next: true });
      });
      expect(result.current.messages.map(m => m.responseSources)).toEqual([[b], [a, b]]);
      act(() => fake.emit("sources", { event: "stream_end", chat_id: "sources", response_sources: [] }));
      expect(result.current.messages[1].responseSources).toEqual([]);
    });

    await runScenario(async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"],
      });
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("coalesce-fast-path", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });
      const projectSpy = vi.spyOn(ThreadTranscript.prototype, "project");
      const stringifySpy = vi.spyOn(JSON, "stringify");
      const stringifyTargets = () => stringifySpy.mock.calls.map(([arg]) => arg);

      await act(async () => {
        for (let i = 0; i < 40; i += 1) {
          fake.emit("coalesce-fast-path", {
            event: "delta",
            chat_id: "coalesce-fast-path",
            turn_id: "turn-1",
            stream_id: "answer-1",
            turn_seq: i + 1,
            text: `a${i}`,
          });
        }
        await vi.advanceTimersByTimeAsync(68);
      });
      expect(projectSpy).toHaveBeenCalledTimes(1);
      expect(stringifyTargets()).not.toContain(undefined);
      expect(result.current.messages.at(-1)?.content).toBe(
        Array.from({ length: 40 }, (_, i) => `a${i}`).join(""),
      );

      projectSpy.mockClear();
      stringifySpy.mockClear();
      await act(async () => {
        for (let i = 0; i < 10; i += 1) {
          fake.emit("coalesce-fast-path", {
            event: "delta",
            chat_id: "coalesce-fast-path",
            turn_id: "turn-2",
            stream_id: "answer-2",
            turn_seq: i + 1,
            text: `b${i}`,
            response_sources: [{ provider: "openai", model: "gpt-5", preset: "default", fallback: false }],
            response_input_ids: ["user:turn-2"],
          });
        }
        fake.emit("coalesce-fast-path", {
          event: "delta",
          chat_id: "coalesce-fast-path",
          turn_id: "turn-2",
          stream_id: "answer-2",
          turn_seq: 11,
          text: ":fallback",
          response_sources: [{ provider: "xai", model: "grok", preset: "backup", fallback: true }],
          response_input_ids: ["user:turn-2"],
        });
        await vi.advanceTimersByTimeAsync(68);
      });
      expect(projectSpy).toHaveBeenCalledTimes(2);
      expect(
        stringifyTargets().some((arg) => Array.isArray(arg) && arg.some((item) => typeof item === "object" || item === "user:turn-2")),
      ).toBe(false);
    });
  });

  it("updates one stable compaction row through terminal phases and keeps hydrated terminal compactions", () => {
    for (const phase of ["succeeded", "failed", "cancelled"] as const) {
      runSyncScenario(() => {
        const fake = fakeClient();
        const { result } = renderHook(
          () => useNanobotStream("chat-compaction", EMPTY_MESSAGES),
          { wrapper: wrap(fake.client) },
        );

        act(() => {
          fake.emit("chat-compaction", {
            event: "context_compaction",
            chat_id: "chat-compaction",
            compaction_id: "compact-1",
            phase: "started",
            reason: "idle",
          });
        });

        expect(result.current.messages, `phase=${phase}`).toHaveLength(1);
        const createdAt = result.current.messages[0].createdAt;
        expect(result.current.messages[0], `phase=${phase}`).toMatchObject({
          id: "compaction-compact-1",
          kind: "compaction",
          compaction: {
            id: "compact-1",
            phase: "started",
            reason: "idle",
            announce: true,
          },
        });

        act(() => {
          fake.emit("chat-compaction", {
            event: "context_compaction",
            chat_id: "chat-compaction",
            compaction_id: "compact-1",
            phase,
            reason: "idle",
          });
        });

        expect(result.current.messages, `phase=${phase}`).toHaveLength(1);
        expect(result.current.messages[0], `phase=${phase}`).toMatchObject({
          id: "compaction-compact-1",
          createdAt,
          compaction: {
            phase,
            reason: "idle",
            announce: true,
          },
        });
      });
    }

    runSyncScenario(() => {
      const fake = fakeClient();
      const initial = [{ id: "compaction-c1", role: "assistant" as const, content: "",
        kind: "compaction" as const, createdAt: 123,
        compaction: { id: "c1", phase: "succeeded" as const } }];
      const { result } = renderHook(() => useNanobotStream("chat", initial), {
        wrapper: wrap(fake.client),
      });
      act(() => fake.emit("chat", { event: "context_compaction", chat_id: "chat",
        compaction_id: "c1", phase: "started" }));
      expect(result.current.messages).toEqual(initial);
    });
  });

  it("batches answer deltas into one animation frame, paces visible updates, and flushes final ordered text", async () => {
    await runScenario(async () => {
      const fake = fakeClient();
      const requestFrame = vi.spyOn(window, "requestAnimationFrame");
      const { result } = renderHook(() => useNanobotStream("chat-batch", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-batch", {
          event: "delta",
          chat_id: "chat-batch",
          text: "Hello",
        });
        fake.emit("chat-batch", {
          event: "delta",
          chat_id: "chat-batch",
          text: " world",
        });
      });

      expect(requestFrame).toHaveBeenCalledTimes(1);
      expect(result.current.messages).toHaveLength(0);

      await flushStreamFrame();

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "Hello world",
        isStreaming: true,
      });
    });

    runSyncScenario(() => {
      vi.useFakeTimers();
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
      const frames: FrameRequestCallback[] = [];
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        frames.push(callback);
        return frames.length;
      });
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("paced", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });
      act(() => fake.emit("paced", { event: "delta", chat_id: "paced", text: "first" }));
      expect(frames).toHaveLength(1);
      act(() => frames.shift()!(1_000));
      expect(result.current.messages[0].content).toBe("first");
      act(() => {
        fake.emit("paced", { event: "delta", chat_id: "paced", text: " 中文" });
        fake.emit("paced", { event: "delta", chat_id: "paced", text: "🚀" });
        vi.advanceTimersByTime(49);
      });
      expect(frames).toHaveLength(0);
      expect(result.current.messages[0].content).toBe("first");
      now.mockReturnValue(1_050);
      act(() => vi.advanceTimersByTime(1));
      expect(frames).toHaveLength(1);
      act(() => frames.shift()!(1_050));
      expect(result.current.messages[0].content).toBe("first 中文🚀");
      act(() => {
        fake.emit("paced", { event: "delta", chat_id: "paced", text: " tail" });
        fake.emit("paced", { event: "stream_end", chat_id: "paced" });
      });
      expect(result.current.messages[0].content).toBe("first 中文🚀 tail");
      act(() => fake.emit("paced", { event: "turn_end", chat_id: "paced" }));
      expect(result.current.messages[0].isStreaming).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("coalesces and buffers deltas for hidden tabs and hidden chat views and flushes on return", () => {
    for (const pending of ["frame", "timer"] as const) {
      runSyncScenario(() => {
        vi.useFakeTimers();
        const descriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
        vi.spyOn(performance, "now").mockReturnValue(1_000);
        const frames: FrameRequestCallback[] = [];
        vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
          frames.push(callback);
          return frames.length;
        });
        const fake = fakeClient();
        const { result } = renderHook(() => useNanobotStream("visibility", EMPTY_MESSAGES), {
          wrapper: wrap(fake.client),
        });
        const visibility = (value: string) => {
          Object.defineProperty(document, "visibilityState", { configurable: true, value });
          document.dispatchEvent(new Event("visibilitychange"));
        };
        try {
          act(() => fake.emit("visibility", { event: "delta", chat_id: "visibility", text: "first" }));
          if (pending === "timer") act(() => frames.shift()!(1_000));
          act(() => {
            fake.emit("visibility", { event: "delta", chat_id: "visibility", text: " hidden" });
            visibility("hidden");
            vi.advanceTimersByTime(999);
          });
          expect(result.current.messages[0]?.content, `pending=${pending}`).toBe(pending === "timer" ? "first" : undefined);
          act(() => vi.advanceTimersByTime(1));
          expect(result.current.messages[0].content, `pending=${pending}`).toBe("first hidden");
          act(() => {
            fake.emit("visibility", { event: "delta", chat_id: "visibility", text: " returned" });
            visibility("visible");
          });
          expect(result.current.messages[0].content, `pending=${pending}`).toBe("first hidden returned");
          expect(vi.getTimerCount(), `pending=${pending}`).toBe(0);
        } finally {
          if (descriptor) Object.defineProperty(document, "visibilityState", descriptor);
          else Reflect.deleteProperty(document, "visibilityState");
        }
      });
    }

    runSyncScenario(() => {
      vi.useFakeTimers();
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      const requestFrame = vi.spyOn(window, "requestAnimationFrame");

      try {
        const fake = fakeClient();
        const { result } = renderHook(
          () => useNanobotStream("chat-background", EMPTY_MESSAGES),
          { wrapper: wrap(fake.client) },
        );

        act(() => {
          fake.emit("chat-background", {
            event: "delta",
            chat_id: "chat-background",
            text: "Quiet",
          });
          fake.emit("chat-background", {
            event: "delta",
            chat_id: "chat-background",
            text: " background",
          });
        });

        expect(requestFrame).not.toHaveBeenCalled();
        expect(result.current.messages).toHaveLength(0);

        act(() => vi.advanceTimersByTime(1_000));

        expect(result.current.messages[0]).toMatchObject({
          content: "Quiet background",
          isStreaming: true,
        });
      } finally {
        if (visibilityDescriptor) {
          Object.defineProperty(document, "visibilityState", visibilityDescriptor);
        } else {
          Reflect.deleteProperty(document, "visibilityState");
        }
      }
    });

    runSyncScenario(() => {
      vi.useFakeTimers();
      const fake = fakeClient();
      const Client = wrap(fake.client);
      let visible = false;
      const { result, rerender } = renderHook(() => useNanobotStream("hidden-view", EMPTY_MESSAGES), {
        wrapper: ({ children }) => <Client><ThreadVisibilityContext.Provider value={visible}>{children}</ThreadVisibilityContext.Provider></Client>,
      });
      act(() => {
        for (let seq = 1; seq <= 100; seq++) fake.emit("hidden-view", {
          event: "delta", chat_id: "hidden-view", text: "x", turn_id: "turn", turn_seq: seq,
        });
      });
      expect(result.current.messages).toHaveLength(0);
      visible = true;
      rerender();
      expect(result.current.messages[0]).toMatchObject({ content: "x".repeat(100), turnSeq: 100 });
    });
  });

  it("keeps the turn pending across reconnects and clears stale stream state when the transport resets a run", async () => {
    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-reconnect", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );

      act(() => {
        fake.emit("chat-reconnect", {
          event: "goal_status",
          chat_id: "chat-reconnect",
          status: "running",
          started_at: 1_700,
        });
        fake.emit("chat-reconnect", {
          event: "delta",
          chat_id: "chat-reconnect",
          text: "partial",
        });
      });
      await flushStreamFrame();
      const assistantId = result.current.messages[0].id;
      expect(result.current.isStreaming).toBe(true);

      act(() => fake.emitStatus("reconnecting"));
      expect(result.current.runStartedAt).toBe(1_700);
      expect(result.current.isStreaming).toBe(true);
      expect(result.current.messages[0]).toMatchObject({
        id: assistantId,
        content: "partial",
        isStreaming: true,
      });

      act(() => {
        fake.emitStatus("open");
        fake.emit("chat-reconnect", {
          event: "goal_status",
          chat_id: "chat-reconnect",
          status: "running",
          started_at: 1_800,
        });
        fake.emit("chat-reconnect", {
          event: "delta",
          chat_id: "chat-reconnect",
          text: " resumed",
        });
      });
      await flushStreamFrame();

      expect(result.current.runStartedAt).toBe(1_800);
      expect(result.current.isStreaming).toBe(true);
      expect(result.current.messages[0]).toMatchObject({
        id: assistantId,
        content: "partial resumed",
        isStreaming: true,
      });
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-reconnect-reset", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );

      act(() => {
        fake.emit("chat-reconnect-reset", {
          event: "goal_status",
          chat_id: "chat-reconnect-reset",
          status: "running",
          started_at: 1_700,
        });
        fake.emit("chat-reconnect-reset", {
          event: "delta",
          chat_id: "chat-reconnect-reset",
          text: "partial",
        });
      });
      await flushStreamFrame();
      expect(result.current.isStreaming).toBe(true);

      act(() => fake.emitRunStatus("chat-reconnect-reset", null));

      expect(result.current.runStartedAt).toBeNull();
      expect(result.current.isStreaming).toBe(false);
      expect(result.current.messages[0]).toMatchObject({
        content: "partial",
        isStreaming: false,
      });
    });
  });

  it("flushes pending delta text on turn_end and stamps usage, context window, completion time, and latency", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-flush", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-flush", {
          event: "delta",
          chat_id: "chat-flush",
          text: "final chunk",
        });
        fake.emit("chat-flush", {
          event: "turn_end",
          chat_id: "chat-flush",
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "final chunk",
        isStreaming: false,
      });
      expect(result.current.isStreaming).toBe(false);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-usage", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-usage", {
          event: "delta",
          chat_id: "chat-usage",
          text: "done",
          turn_id: "turn-usage",
        });
        fake.emit("chat-usage", {
          event: "turn_end",
          chat_id: "chat-usage",
          turn_id: "turn-usage",
          latency_ms: 18_200,
          context_window_tokens: 128_000,
          usage: {
            prompt_tokens: 12_400,
            completion_tokens: 823,
            cached_tokens: 9_672,
            context_tokens: 8_100,
            request_count: 3,
          },
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0]).toMatchObject({
        content: "done",
        isStreaming: false,
        latencyMs: 18_200,
        contextWindowTokens: 128_000,
        usage: {
          prompt_tokens: 12_400,
          completion_tokens: 823,
          cached_tokens: 9_672,
          context_tokens: 8_100,
          request_count: 3,
        },
      });
    });

    runSyncScenario(() => {
      const completedAt = Date.UTC(2026, 6, 25, 12, 34, 56);
      vi.spyOn(Date, "now").mockReturnValue(completedAt);
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-lat", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-lat", {
          event: "delta",
          chat_id: "chat-lat",
          text: "Hi",
        });
      });

      act(() => {
        fake.emit("chat-lat", {
          event: "turn_end",
          chat_id: "chat-lat",
          latency_ms: 2400,
        });
      });

      const lastAssistant = [...result.current.messages]
        .reverse()
        .find((m) => m.role === "assistant");
      expect(lastAssistant?.latencyMs).toBe(2400);
      expect(lastAssistant?.completedAt).toBe(completedAt);
    });
  });

  it("exposes typed recovery state, validates continue actions, and keeps saved-reply facts consistent", async () => {
    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-recovery", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-recovery", {
          event: "goal_status",
          chat_id: "chat-recovery",
          status: "running",
          started_at: 1_700,
        });
      });
      expect(result.current.runStartedAt).toBe(1_700);

      act(() => {
        fake.emit("chat-recovery", {
          event: "recovery_state",
          chat_id: "chat-recovery",
          recovery_id: "recovery-1",
          status: "awaiting_user",
          reason: "tool_state_uncertain",
          can_continue: false,
        });
      });

      expect(result.current.recoveryState).toEqual({
        recovery_id: "recovery-1",
        status: "awaiting_user",
        reason: "tool_state_uncertain",
        can_continue: false,
      });
      expect(result.current.isStreaming).toBe(false);
      expect(result.current.runStartedAt).toBeNull();
      expect(fake.client.getRunState("chat-recovery").active).toBe(false);

      act(() => {
        fake.emit("chat-recovery", {
          event: "recovery_state",
          chat_id: "chat-recovery",
          recovery_id: "recovery-1",
          status: "awaiting_user",
          reason: "tool_state_uncertain",
          can_continue: true,
        });
      });

      await act(async () => result.current.continueRecovery());
      expect(fake.requestMutation).toHaveBeenCalledWith("recovery.continue", {
        chat_id: "chat-recovery",
        recovery_id: "recovery-1",
      });

      act(() => {
        fake.emit("chat-recovery", {
          event: "recovery_state",
          chat_id: "chat-recovery",
          recovery_id: "recovery-1",
          status: "recovered",
        });
      });
      expect(result.current.isStreaming).toBe(false);
      expect(fake.client.getRunState("chat-recovery").active).toBe(false);
    });

    for (const preserved of [true, false, undefined]) {
      runSyncScenario(() => {
        const fake = fakeClient();
        const { result } = renderHook(() => useNanobotStream("chat-preserved", EMPTY_MESSAGES), {
          wrapper: wrap(fake.client),
        });
        const state = {
          recovery_id: "preserved-1", status: "awaiting_user" as const,
          reason: "model_request_failed", failure_error_kind: "connection",
          ...(preserved === undefined ? {} : { reply_preserved: preserved }),
        };
        act(() => fake.emit("chat-preserved", {
          event: "recovery_state", chat_id: "chat-preserved", ...state,
        }));
        expect(result.current.recoveryState, `preserved=${String(preserved)}`).toEqual(state);
        act(() => fake.emit("chat-preserved", {
          event: "attached", chat_id: "chat-preserved", recovery_state: state,
        }));
        expect(result.current.recoveryState, `preserved=${String(preserved)}`).toEqual(state);
      });
    }
  });

  it("reconciles missed model recovery state on attach without letting historical recovered state clear an active turn", () => {
    for (const status of ["awaiting_user", "resuming"] as const) {
      runSyncScenario(() => {
        const fake = fakeClient();
        const { result } = renderHook(() => useNanobotStream("chat-recovery", EMPTY_MESSAGES), {
          wrapper: wrap(fake.client),
        });
        act(() => {
          fake.emit("chat-recovery", {
            event: "turn_end", chat_id: "chat-recovery",
            outcome: "failed", failure_kind: "model", failure_error_kind: "connection",
          });
        });
        expect(result.current.streamError?.kind, `status=${status}`).toBe("model_request_failed");
        act(() => {
          fake.emit("chat-recovery", {
            event: "attached", chat_id: "chat-recovery",
            recovery_state: {
              recovery_id: "recovery-1", status,
              reason: status === "resuming" ? "user_confirmed" : "model_request_failed",
              failure_error_kind: "connection",
            },
          });
        });
        expect(result.current.streamError, `status=${status}`).toBeNull();
        expect(result.current.recoveryState?.status, `status=${status}`).toBe(status);
        expect(result.current.isStreaming, `status=${status}`).toBe(status === "resuming");
      });
    }

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-recovered-history", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );

      act(() => {
        fake.emit("chat-recovered-history", {
          event: "goal_status",
          chat_id: "chat-recovered-history",
          status: "running",
          started_at: 1_700,
        });
        fake.emit("chat-recovered-history", {
          event: "attached",
          chat_id: "chat-recovered-history",
          recovery_state: {
            recovery_id: "old-recovery",
            status: "recovered",
          },
        });
      });

      expect(result.current.isStreaming).toBe(true);
      expect(result.current.runStartedAt).toBe(1_700);
      expect(fake.client.finishRunLocally).not.toHaveBeenCalled();
    });
  });

  it("preserves proactive automation source metadata on complete, streamed, and stream_end-only assistant messages", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-cron", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-cron", {
          event: "message",
          chat_id: "chat-cron",
          text: "Time to drink water.",
          source: { kind: "cron", label: "drink water" },
        });
      });

      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "Time to drink water.",
        source: { kind: "cron", label: "drink water" },
      });
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-cron-stream", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });
      const source = { kind: "cron", label: "Repo check" };

      act(() => {
        fake.emit("chat-cron-stream", {
          event: "delta",
          chat_id: "chat-cron-stream",
          text: "Repo ",
          source,
        });
        fake.emit("chat-cron-stream", {
          event: "stream_end",
          chat_id: "chat-cron-stream",
          source,
        });
        fake.emit("chat-cron-stream", {
          event: "turn_end",
          chat_id: "chat-cron-stream",
        });
      });

      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "Repo ",
        isStreaming: false,
        source,
      });
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-cron-stream-end", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });
      const source = { kind: "cron", label: "Repo check" };

      act(() => {
        fake.emit("chat-cron-stream-end", {
          event: "stream_end",
          chat_id: "chat-cron-stream-end",
          text: "Repo clean.",
          source,
        });
      });

      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "Repo clean.",
        isStreaming: true,
        source,
      });
    });
  });

  it("initializes streaming state from hydrated history and completed turns and drops pending work when switching chats", async () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const initialMessages = [
        {
          id: "a1",
          role: "assistant" as const,
          content: "Cron test",
          turnId: "cron:run",
          createdAt: Date.now(),
        },
        {
          id: "t1",
          role: "tool" as const,
          kind: "trace" as const,
          content: "message({})",
          traces: ["message({})"],
          turnId: "cron:run",
          createdAt: Date.now(),
        },
      ];

      const { result } = renderHook(
        () => useNanobotStream("chat-cron-done", initialMessages),
        { wrapper: wrap(fake.client) },
      );

      expect(result.current.messages.at(-1)?.kind).toBe("trace");
      expect(result.current.isStreaming).toBe(false);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const initialMessages: UIMessage[] = [{
        id: "cached-tool-activity", role: "tool", kind: "trace", content: "exec(…)",
        traces: ["exec(…)"], turnId: "completed-tool-turn", isStreaming: true, createdAt: 1,
      }];
      const initialProps = {
        chatId: "completed-tools",
        initialMessages,
        completedTurnIds: ["completed-tool-turn"],
      };
      const { result, rerender } = renderHook((props: typeof initialProps) => useNanobotStream(
        props.chatId, props.initialMessages, false, undefined, undefined, props.completedTurnIds,
      ), { wrapper: wrap(fake.client), initialProps });
      expect(result.current.isStreaming).toBe(false);
      rerender({
        chatId: "active-tools",
        initialMessages: [{ ...initialMessages[0], turnId: "active-tool-turn" }],
        completedTurnIds: [],
      });
      expect(result.current.isStreaming).toBe(true);
      rerender(initialProps);
      expect(result.current.isStreaming).toBe(false);
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const { result, rerender } = renderHook(
        ({ chatId }: { chatId: string }) => useNanobotStream(chatId, EMPTY_MESSAGES),
        {
          wrapper: wrap(fake.client),
          initialProps: { chatId: "chat-old" },
        },
      );
      expect(result.current.messagesKey).toBe("chat-old");

      act(() => {
        fake.emit("chat-old", {
          event: "delta",
          chat_id: "chat-old",
          text: "stale",
        });
      });

      rerender({ chatId: "chat-new" });
      expect(result.current.messagesKey).toBe("chat-new");

      act(() => {
        fake.emit("chat-new", {
          event: "delta",
          chat_id: "chat-new",
          text: "fresh",
        });
      });
      await flushStreamFrame();

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "fresh",
      });
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const initialMessages = [{
        id: "m1",
        role: "assistant" as const,
        content: "Using tools",
        createdAt: Date.now(),
      }];
      const { result } = renderHook(
        () => useNanobotStream("chat-p", initialMessages, true),
        { wrapper: wrap(fake.client) },
      );

      expect(result.current.isStreaming).toBe(true);
    });
  });

  it("collapses tool hints, agent_ui progress, and structured tool_events into trace rows", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-t", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-t", {
          event: "message",
          chat_id: "chat-t",
          text: 'weather("get")',
          kind: "tool_hint",
        });
        fake.emit("chat-t", {
          event: "message",
          chat_id: "chat-t",
          text: 'search "hk weather"',
          kind: "tool_hint",
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].kind).toBe("trace");
      expect(result.current.messages[0].role).toBe("tool");
      expect(result.current.messages[0].traces).toEqual([
        'weather("get")',
        'search "hk weather"',
      ]);

      act(() => {
        fake.emit("chat-t", {
          event: "message",
          chat_id: "chat-t",
          text: "## Summary",
        });
      });

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[1].role).toBe("assistant");
      expect(result.current.messages[1].kind).toBeUndefined();
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-au", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });
      act(() => {
        fake.emit("chat-au", {
          event: "message",
          chat_id: "chat-au",
          text: "progress · panel tick",
          kind: "progress",
          agent_ui: {
            kind: "panel",
            data: { version: 1, event: "tick", id: "x1" },
          },
        });
      });
      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].kind).toBe("trace");
      expect(result.current.messages[0].content).toContain("panel tick");
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-tool-events", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-tool-events", {
          event: "message",
          chat_id: "chat-tool-events",
          text: 'search "hermes"',
          kind: "tool_hint",
          tool_events: [
            {
              phase: "start",
              name: "web_search",
              arguments: { query: "NousResearch hermes-agent", count: 8 },
            },
            {
              phase: "start",
              name: "web_search",
              arguments: { query: "hermes-agent GitHub stars", count: 8 },
            },
          ],
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].traces).toEqual([
        'web_search({"query":"NousResearch hermes-agent","count":8})',
        'web_search({"query":"hermes-agent GitHub stars","count":8})',
      ]);
      expect(result.current.messages[0].content).toBe(
        'web_search({"query":"hermes-agent GitHub stars","count":8})',
      );
    });
  });

  it("dedupes finish/error tool events, preserves phase updates, and upgrades hosted search placeholders", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-tool-finish", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-tool-finish", {
          event: "message",
          chat_id: "chat-tool-finish",
          text: 'exec({"cmd":"ls"})',
          kind: "tool_hint",
          tool_events: [{
            phase: "start",
            call_id: "call-exec",
            name: "exec",
            arguments: { cmd: "ls" },
          }],
        });
        fake.emit("chat-tool-finish", {
          event: "message",
          chat_id: "chat-tool-finish",
          text: "",
          kind: "progress",
          tool_events: [
            {
              phase: "end",
              call_id: "call-exec",
              name: "exec",
              arguments: { cmd: "ls" },
              result: "ok",
            },
            {
              phase: "error",
              call_id: "call-read",
              name: "read_file",
              arguments: { path: "notes.md" },
              error: "missing",
            },
          ],
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].traces).toEqual([
        'exec({"cmd":"ls"})',
        'read_file({"path":"notes.md"})',
      ]);
      expect(result.current.messages[0].toolEvents).toMatchObject([
        { phase: "end", call_id: "call-exec", name: "exec" },
        { phase: "error", call_id: "call-read", name: "read_file", error: "missing" },
      ]);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-hosted-search", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-hosted-search", {
          event: "message",
          chat_id: "chat-hosted-search",
          text: "web_search()",
          kind: "tool_hint",
          tool_events: [{
            phase: "start",
            call_id: "ws-1",
            name: "web_search",
            arguments: {},
          }],
        });
        fake.emit("chat-hosted-search", {
          event: "message",
          chat_id: "chat-hosted-search",
          text: "",
          kind: "progress",
          tool_events: [{
            phase: "end",
            call_id: "ws-1",
            name: "web_search",
            arguments: { query: "nanobot news" },
            result: { status: "completed" },
          }],
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].traces).toEqual([
        'web_search({"query":"nanobot news"})',
      ]);
      expect(result.current.messages[0].toolEvents).toMatchObject([{
        phase: "end",
        call_id: "ws-1",
        arguments: { query: "nanobot news" },
      }]);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-tool-phase", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      const args = { name: "github", args: ["repo", "view"], json: "true" };
      act(() => {
        fake.emit("chat-tool-phase", {
          event: "message",
          chat_id: "chat-tool-phase",
          text: "",
          kind: "tool_hint",
          tool_events: [{
            phase: "start",
            call_id: "call-cli",
            name: "run_cli_app",
            arguments: args,
          }],
        });
        fake.emit("chat-tool-phase", {
          event: "message",
          chat_id: "chat-tool-phase",
          text: "",
          kind: "progress",
          tool_events: [{
            phase: "error",
            call_id: "call-cli",
            name: "run_cli_app",
            arguments: args,
            error: "Error: CLI app 'github' not found",
          }],
        });
      });

      expect(result.current.messages[0].traces).toEqual([
        'run_cli_app({"name":"github","args":["repo","view"],"json":"true"})',
      ]);
      expect(result.current.messages[0].toolEvents).toMatchObject([
        {
          phase: "error",
          call_id: "call-cli",
          name: "run_cli_app",
          error: "Error: CLI app 'github' not found",
        },
      ]);
    });
  });

  it("renders live file_edit activity separately from non-file tool traces and replaces matching file tool events", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-file-edit", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-file-edit", {
          event: "message",
          chat_id: "chat-file-edit",
          text: 'write_file({"path":"foo.txt"})',
          kind: "tool_hint",
        });
        fake.emit("chat-file-edit", {
          event: "file_edit",
          chat_id: "chat-file-edit",
          edits: [{
            call_id: "call-write",
            tool: "write_file",
            path: "foo.txt",
            phase: "start",
            added: 1,
            deleted: 0,
            approximate: true,
            status: "editing",
          }],
        });
        fake.emit("chat-file-edit", {
          event: "file_edit",
          chat_id: "chat-file-edit",
          edits: [{
            call_id: "call-write",
            tool: "write_file",
            path: "foo.txt",
            phase: "end",
            added: 3,
            deleted: 1,
            approximate: false,
            status: "done",
          }],
        });
      });

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[0]).toMatchObject({
        role: "tool",
        kind: "trace",
        traces: ['write_file({"path":"foo.txt"})'],
      });
      expect(result.current.messages[1]).toMatchObject({
        role: "tool",
        kind: "trace",
        fileEdits: [{
          call_id: "call-write",
          status: "done",
          added: 3,
          deleted: 1,
          approximate: false,
        }],
      });
      expect(result.current.messages[1].activitySegmentId).toBeTruthy();
      expect(result.current.messages[1].activitySegmentId).not.toBe(
        result.current.messages[0].activitySegmentId,
      );
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-file-edit-events", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-file-edit-events", {
          event: "message",
          chat_id: "chat-file-edit-events",
          text: 'write_file({"path":"foo.txt"})',
          kind: "tool_hint",
          tool_events: [{
            phase: "start",
            call_id: "call-write",
            name: "write_file",
            arguments: { path: "foo.txt", content: "hello\n" },
          }],
        });
        fake.emit("chat-file-edit-events", {
          event: "file_edit",
          chat_id: "chat-file-edit-events",
          edits: [{
            call_id: "call-write",
            tool: "write_file",
            path: "foo.txt",
            phase: "start",
            added: 1,
            deleted: 0,
            approximate: true,
            status: "editing",
          }],
        });
        fake.emit("chat-file-edit-events", {
          event: "message",
          chat_id: "chat-file-edit-events",
          text: "",
          kind: "progress",
          tool_events: [{
            phase: "end",
            call_id: "call-write",
            name: "write_file",
            arguments: { path: "foo.txt", content: "hello\n" },
            result: "ok",
          }],
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0]).toMatchObject({
        role: "tool",
        kind: "trace",
        traces: [],
        fileEdits: [{
          call_id: "call-write",
          tool: "write_file",
          path: "foo.txt",
          status: "editing",
        }],
      });
      expect(result.current.messages[0].toolEvents).toBeUndefined();
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-file-edit-mixed-tools", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-file-edit-mixed-tools", {
          event: "message",
          chat_id: "chat-file-edit-mixed-tools",
          text: "",
          kind: "tool_hint",
          tool_events: [
            {
              phase: "start",
              call_id: "call-read",
              name: "read_file",
              arguments: { path: "quicksort.py" },
            },
            {
              phase: "start",
              call_id: "call-write",
              name: "write_file",
              arguments: { path: "sorting/quicksort.py", content: "def quicksort():\n" },
            },
          ],
        });
        fake.emit("chat-file-edit-mixed-tools", {
          event: "file_edit",
          chat_id: "chat-file-edit-mixed-tools",
          edits: [{
            call_id: "call-write",
            tool: "write_file",
            path: "sorting/quicksort.py",
            phase: "end",
            added: 3,
            deleted: 0,
            approximate: false,
            status: "done",
          }],
        });
      });

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[0]).toMatchObject({
        role: "tool",
        kind: "trace",
        traces: ['read_file({"path":"quicksort.py"})'],
      });
      expect(result.current.messages[0].toolEvents?.map((event) => event.name)).toEqual(["read_file"]);
      expect(result.current.messages[0].fileEdits).toBeUndefined();
      expect(result.current.messages[1]).toMatchObject({
        role: "tool",
        kind: "trace",
        traces: [],
        fileEdits: [{
          call_id: "call-write",
          tool: "write_file",
          path: "sorting/quicksort.py",
          status: "done",
        }],
      });
      expect(result.current.messages[1].toolEvents).toBeUndefined();
    });
  });

  it("handles multi-file apply_patch, pending file_edit placeholder upgrades, and updates after interleaved progress", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-apply-patch-many", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-apply-patch-many", {
          event: "message",
          chat_id: "chat-apply-patch-many",
          text: "apply_patch()",
          kind: "tool_hint",
          tool_events: [{
            phase: "start",
            call_id: "call-patch",
            name: "apply_patch",
            arguments: { edits: [] },
          }],
        });
        fake.emit("chat-apply-patch-many", {
          event: "file_edit",
          chat_id: "chat-apply-patch-many",
          edits: [
            {
              call_id: "call-patch",
              tool: "apply_patch",
              path: "USER.md",
              phase: "end",
              added: 0,
              deleted: 3,
              approximate: false,
              status: "done",
            },
            {
              call_id: "call-patch",
              tool: "apply_patch",
              path: "MEMORY.md",
              phase: "end",
              added: 0,
              deleted: 4,
              approximate: false,
              status: "done",
            },
          ],
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].traces).toEqual([]);
      expect(result.current.messages[0].toolEvents).toBeUndefined();
      expect(result.current.messages[0].fileEdits?.map((edit) => edit.path)).toEqual([
        "USER.md",
        "MEMORY.md",
      ]);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-file-edit-pending", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-file-edit-pending", {
          event: "file_edit",
          chat_id: "chat-file-edit-pending",
          edits: [{
            call_id: "call-write",
            tool: "write_file",
            path: "",
            phase: "start",
            added: 1,
            deleted: 0,
            approximate: true,
            status: "editing",
            pending: true,
          }],
        });
        fake.emit("chat-file-edit-pending", {
          event: "file_edit",
          chat_id: "chat-file-edit-pending",
          edits: [{
            call_id: "call-write",
            tool: "write_file",
            path: "foo.txt",
            phase: "start",
            added: 12,
            deleted: 0,
            approximate: true,
            status: "editing",
          }],
        });
      });

      const fileEditMessages = result.current.messages.filter((message) => message.fileEdits?.length);
      expect(fileEditMessages).toHaveLength(1);
      expect(fileEditMessages[0].fileEdits).toEqual([{
        call_id: "call-write",
        tool: "write_file",
        path: "foo.txt",
        phase: "start",
        added: 12,
        deleted: 0,
        approximate: true,
        status: "editing",
      }]);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-file-edit-progress", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-file-edit-progress", {
          event: "message",
          chat_id: "chat-file-edit-progress",
          text: 'write_file({"path":"foo.txt"})',
          kind: "tool_hint",
        });
        fake.emit("chat-file-edit-progress", {
          event: "file_edit",
          chat_id: "chat-file-edit-progress",
          edits: [{
            call_id: "call-write",
            tool: "write_file",
            path: "foo.txt",
            phase: "start",
            added: 12,
            deleted: 0,
            approximate: true,
            status: "editing",
          }],
        });
        fake.emit("chat-file-edit-progress", {
          event: "message",
          chat_id: "chat-file-edit-progress",
          text: "still working",
          kind: "progress",
        });
        fake.emit("chat-file-edit-progress", {
          event: "file_edit",
          chat_id: "chat-file-edit-progress",
          edits: [{
            call_id: "call-write",
            tool: "write_file",
            path: "foo.txt",
            phase: "end",
            added: 30,
            deleted: 0,
            approximate: false,
            status: "done",
          }],
        });
      });

      const fileEditMessages = result.current.messages.filter((message) => message.fileEdits?.length);
      expect(fileEditMessages).toHaveLength(1);
      expect(fileEditMessages[0].fileEdits).toEqual([{
        call_id: "call-write",
        tool: "write_file",
        path: "foo.txt",
        phase: "end",
        added: 30,
        deleted: 0,
        approximate: false,
        status: "done",
      }]);
    });
  });

  it("separates and orders reasoning and file edit activity segments", async () => {
    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-file-segments", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-file-segments", {
          event: "reasoning_delta",
          chat_id: "chat-file-segments",
          text: "Plan.",
        });
        fake.emit("chat-file-segments", {
          event: "reasoning_end",
          chat_id: "chat-file-segments",
        });
        fake.emit("chat-file-segments", {
          event: "message",
          chat_id: "chat-file-segments",
          text: 'edit_file({"path":"foo.txt"})',
          kind: "tool_hint",
        });
        fake.emit("chat-file-segments", {
          event: "file_edit",
          chat_id: "chat-file-segments",
          edits: [{
            call_id: "call-edit",
            tool: "edit_file",
            path: "foo.txt",
            phase: "start",
            added: 1,
            deleted: 1,
            approximate: true,
            status: "editing",
          }],
        });
        fake.emit("chat-file-segments", {
          event: "reasoning_delta",
          chat_id: "chat-file-segments",
          text: "Review result.",
        });
      });

      await flushStreamFrame();

      expect(result.current.messages).toHaveLength(4);
      const firstSegment = result.current.messages[0].activitySegmentId;
      expect(firstSegment).toBeTruthy();
      expect(result.current.messages[1].activitySegmentId).toBe(firstSegment);
      expect(result.current.messages[2].activitySegmentId).toBeTruthy();
      expect(result.current.messages[2].activitySegmentId).not.toBe(firstSegment);
      expect(result.current.messages[3].activitySegmentId).toBeTruthy();
      expect(result.current.messages[3].activitySegmentId).not.toBe(result.current.messages[2].activitySegmentId);
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-file-order", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-file-order", {
          event: "file_edit",
          chat_id: "chat-file-order",
          edits: [{
            call_id: "call-one",
            tool: "write_file",
            path: "one.txt",
            phase: "start",
            added: 10,
            deleted: 0,
            approximate: true,
            status: "editing",
          }],
        });
        fake.emit("chat-file-order", {
          event: "reasoning_delta",
          chat_id: "chat-file-order",
          text: "Check the next file.",
        });
      });

      await flushStreamFrame();

      act(() => {
        fake.emit("chat-file-order", {
          event: "file_edit",
          chat_id: "chat-file-order",
          edits: [{
            call_id: "call-two",
            tool: "write_file",
            path: "two.txt",
            phase: "start",
            added: 20,
            deleted: 0,
            approximate: true,
            status: "editing",
          }],
        });
      });

      expect(result.current.messages.map((message) => message.fileEdits?.[0]?.path ?? message.reasoning)).toEqual([
        "one.txt",
        "Check the next file.",
        "two.txt",
      ]);
      const fileEditSegments = result.current.messages
        .filter((message) => message.fileEdits?.length)
        .map((message) => message.activitySegmentId);
      expect(fileEditSegments).toHaveLength(2);
      expect(fileEditSegments[0]).not.toBe(fileEditSegments[1]);
    });
  });

  it("preserves and splits assistant answer segments around tool hints and provider-tool boundaries", async () => {
    for (const snapshot of [true, false]) {
      runSyncScenario(() => {
        const fake = fakeClient();
        const { result } = renderHook(() => useNanobotStream("hosted-tool", EMPTY_MESSAGES), { wrapper: wrap(fake.client) });
        act(() => {
          fake.emit("hosted-tool", { event: "delta", chat_id: "hosted-tool", turn_id: "turn", stream_id: "answer", turn_seq: 1, text: "First " });
          fake.emit("hosted-tool", { event: "stream_end", chat_id: "hosted-tool", turn_id: "turn", stream_id: "answer", turn_seq: 2, ...(snapshot ? { text: "First " } : {}), resuming: true });
          fake.emit("hosted-tool", { event: "message", chat_id: "hosted-tool", turn_id: "turn", turn_seq: 3, kind: "tool_hint", text: "web_search(query)" });
          fake.emit("hosted-tool", { event: "delta", chat_id: "hosted-tool", turn_id: "turn", stream_id: "after-tool", turn_seq: 4, text: "second" });
          fake.emit("hosted-tool", { event: "stream_end", chat_id: "hosted-tool", turn_id: "turn", stream_id: "after-tool", turn_seq: 5, ...(snapshot ? { text: "second" } : {}), resuming: true, merge_next: true });
        });
        expect(result.current.messages.map((message) => message.content), `snapshot=${snapshot}`).toEqual(["First ", "web_search(query)", "second"]);
        act(() => {
          fake.emit("hosted-tool", { event: "delta", chat_id: "hosted-tool", turn_id: "turn", stream_id: "after-tool", turn_seq: 6, text: " last" });
          fake.emit("hosted-tool", { event: "stream_end", chat_id: "hosted-tool", turn_id: "turn", stream_id: "after-tool", turn_seq: 7, ...(snapshot ? { text: "second last" } : {}), response_sources: [] });
        });
        expect(result.current.messages.map((message) => message.content), `snapshot=${snapshot}`).toEqual(["First ", "web_search(query)", "second last"]);
        expect(result.current.messages[0].projectionStartSeq, `snapshot=${snapshot}`).toBe(1);
        expect(result.current.messages[2].projectionStartSeq, `snapshot=${snapshot}`).toBe(4);
      });
    }

    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-stream-segments", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-stream-segments", {
          event: "delta",
          chat_id: "chat-stream-segments",
          text: "I created the files.",
        });
        fake.emit("chat-stream-segments", {
          event: "stream_end",
          chat_id: "chat-stream-segments",
        });
        fake.emit("chat-stream-segments", {
          event: "message",
          chat_id: "chat-stream-segments",
          text: 'write_file({"path":"minecraft-fps/options.txt"})',
          kind: "tool_hint",
        });
        fake.emit("chat-stream-segments", {
          event: "delta",
          chat_id: "chat-stream-segments",
          text: "Now I will summarize the edits.",
        });
      });

      await flushStreamFrame();

      expect(result.current.messages).toHaveLength(3);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "I created the files.",
      });
      expect(result.current.messages[1]).toMatchObject({
        role: "tool",
        kind: "trace",
        traces: ['write_file({"path":"minecraft-fps/options.txt"})'],
      });
      expect(result.current.messages[2]).toMatchObject({
        role: "assistant",
        content: "Now I will summarize the edits.",
      });
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-stream-end-final", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-stream-end-final", {
          event: "delta",
          chat_id: "chat-stream-end-final",
          text: "I will inspect the project first.",
        });
        fake.emit("chat-stream-end-final", {
          event: "stream_end",
          chat_id: "chat-stream-end-final",
        });
        fake.emit("chat-stream-end-final", {
          event: "message",
          chat_id: "chat-stream-end-final",
          text: 'exec({"cmd":"ls"})',
          kind: "tool_hint",
        });
        fake.emit("chat-stream-end-final", {
          event: "stream_end",
          chat_id: "chat-stream-end-final",
          text: "Done. Open index.html to play.",
        });
      });

      expect(result.current.messages).toHaveLength(3);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "I will inspect the project first.",
      });
      expect(result.current.messages[1]).toMatchObject({
        role: "tool",
        kind: "trace",
        traces: ['exec({"cmd":"ls"})'],
      });
      expect(result.current.messages[2]).toMatchObject({
        role: "assistant",
        content: "Done. Open index.html to play.",
        isStreaming: true,
      });
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-live-segments", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-live-segments", {
          event: "delta",
          chat_id: "chat-live-segments",
          text: "Lint passed; now rendering the video.",
        });
        fake.emit("chat-live-segments", {
          event: "message",
          chat_id: "chat-live-segments",
          text: 'exec({"cmd":"hyperframes render"})',
          kind: "tool_hint",
        });
        fake.emit("chat-live-segments", {
          event: "delta",
          chat_id: "chat-live-segments",
          text: "Rendered successfully.",
        });
      });

      await flushStreamFrame();

      expect(result.current.messages).toHaveLength(3);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "Lint passed; now rendering the video.",
      });
      expect(result.current.messages[0].reasoning).toBeUndefined();
      expect(result.current.messages[1]).toMatchObject({
        role: "tool",
        kind: "trace",
        traces: ['exec({"cmd":"hyperframes render"})'],
      });
      expect(result.current.messages[2]).toMatchObject({
        role: "assistant",
        content: "Rendered successfully.",
      });
      expect(result.current.messages[2].reasoning).toBeUndefined();
    });
  });

  it("handles stream_end final text, stream_end-only bubbles, length-recovery merges, and post-stream_end tool activity", async () => {
    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-length", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        result.current.send("give a long answer");
      });
      const activeTurnId = fake.client.sendMessage.mock.calls.at(-1)![3]?.turnId;

      act(() => {
        fake.emit("chat-length", {
          event: "delta",
          chat_id: "chat-length",
          text: "first ",
          turn_id: activeTurnId,
        });
      });
      await flushStreamFrame();
      const assistantId = result.current.messages[1].id;

      act(() => {
        fake.emit("chat-length", {
          event: "stream_end",
          chat_id: "chat-length",
          text: "first ",
          resuming: true,
          merge_next: true,
          turn_id: activeTurnId,
        });
      });

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[1]).toMatchObject({
        id: assistantId,
        content: "first ",
        isStreaming: true,
      });

      act(() => {
        fake.emit("chat-length", {
          event: "delta",
          chat_id: "chat-length",
          text: "second",
          turn_id: activeTurnId,
        });
      });
      await flushStreamFrame();

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[1]).toMatchObject({
        id: assistantId,
        content: "first second",
        isStreaming: true,
      });

      act(() => {
        fake.emit("chat-length", {
          event: "turn_end",
          chat_id: "chat-length",
          turn_id: activeTurnId,
        });
      });

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[1]).toMatchObject({
        id: assistantId,
        content: "first second",
        isStreaming: false,
      });
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const onTurnEnd = vi.fn();
      const { result } = renderHook(() => useNanobotStream("chat-s", EMPTY_MESSAGES, false, onTurnEnd), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-s", {
          event: "delta",
          chat_id: "chat-s",
          text: "Hello",
        });
      });

      await flushStreamFrame();

      expect(result.current.isStreaming).toBe(true);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "Hello",
        isStreaming: true,
      });

      act(() => {
        fake.emit("chat-s", {
          event: "stream_end",
          chat_id: "chat-s",
        });
      });

      expect(result.current.isStreaming).toBe(true);
      expect(result.current.messages[0].isStreaming).toBe(true);

      act(() => {
        fake.emit("chat-s", {
          event: "message",
          chat_id: "chat-s",
          kind: "progress",
          text: "Calling tool",
        });
      });

      expect(result.current.isStreaming).toBe(true);
      expect(result.current.messages.at(-1)).toMatchObject({
        role: "tool",
        content: "Calling tool",
      });

      act(() => {
        fake.emit("chat-s", {
          event: "turn_end",
          chat_id: "chat-s",
        });
      });

      expect(result.current.isStreaming).toBe(false);
      expect(result.current.messages.every((message) => !message.isStreaming)).toBe(true);
      expect(onTurnEnd).toHaveBeenCalledTimes(1);
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-stream-final", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-stream-final", {
          event: "delta",
          chat_id: "chat-stream-final",
          text: "![Diagram](diagram.png)",
        });
      });

      await flushStreamFrame();

      act(() => {
        fake.emit("chat-stream-final", {
          event: "stream_end",
          chat_id: "chat-stream-final",
          text: "![Diagram](/api/media/sig/payload)",
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "![Diagram](/api/media/sig/payload)",
        isStreaming: true,
      });
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-stream-end-only", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-stream-end-only", {
          event: "stream_end",
          chat_id: "chat-stream-end-only",
          text: "![Diagram](/api/media/sig/payload)",
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "![Diagram](/api/media/sig/payload)",
        isStreaming: true,
      });
    });
  });

  it("handles reasoning_delta accumulation, empty frames, legacy reasoning messages, answer absorption, and thought latency", async () => {
    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-r", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-r", {
          event: "reasoning_delta",
          chat_id: "chat-r",
          text: "Let me think ",
        });
        fake.emit("chat-r", {
          event: "reasoning_delta",
          chat_id: "chat-r",
          text: "step by step.",
        });
      });

      await flushStreamFrame();

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].role).toBe("assistant");
      expect(result.current.messages[0].reasoning).toBe("Let me think step by step.");
      expect(result.current.messages[0].reasoningStreaming).toBe(true);

      act(() => {
        fake.emit("chat-r", { event: "reasoning_end", chat_id: "chat-r" });
      });

      expect(result.current.messages[0].reasoningStreaming).toBe(false);
      expect(result.current.messages[0].reasoning).toBe("Let me think step by step.");
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-r2", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-r2", {
          event: "reasoning_delta",
          chat_id: "chat-r2",
          text: "Plan first.",
        });
        fake.emit("chat-r2", { event: "reasoning_end", chat_id: "chat-r2" });
        fake.emit("chat-r2", {
          event: "delta",
          chat_id: "chat-r2",
          text: "The answer is 42.",
        });
        fake.emit("chat-r2", { event: "stream_end", chat_id: "chat-r2" });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].content).toBe("The answer is 42.");
      expect(result.current.messages[0].reasoning).toBe("Plan first.");
      expect(result.current.messages[0].reasoningStreaming).toBe(false);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-r3", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-r3", {
          event: "reasoning_delta",
          chat_id: "chat-r3",
          text: "",
        });
      });

      expect(result.current.messages).toHaveLength(0);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-r4", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-r4", {
          event: "message",
          chat_id: "chat-r4",
          text: "one-shot reasoning",
          kind: "reasoning",
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].reasoning).toBe("one-shot reasoning");
      expect(result.current.messages[0].reasoningStreaming).toBe(false);
    });

    await runScenario(async () => {
      const dateNow = vi.spyOn(Date, "now");
      let now = Date.UTC(2026, 5, 1, 0, 0, 0);
      dateNow.mockImplementation(() => now);
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-r5-lat", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });
      await act(async () => {});

      act(() => {
        fake.emit("chat-r5-lat", {
          event: "reasoning_delta",
          chat_id: "chat-r5-lat",
          text: "Thinking through the tests.",
        });
      });
      await flushStreamFrame();

      expect(result.current.messages[0].createdAt).toBe(now);
      now += 2100;
      act(() => {
        fake.emit("chat-r5-lat", { event: "reasoning_end", chat_id: "chat-r5-lat" });
      });

      expect(result.current.messages[0].reasoningStreaming).toBe(false);
      expect(result.current.messages[0].latencyMs).toBe(2100);
    });
  });

  it("separates reasoning across visible output, alternating deltas, user turns, and tool trace boundaries", async () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-r5", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-r5", {
          event: "delta",
          chat_id: "chat-r5",
          text: "hi~",
        });
        fake.emit("chat-r5", { event: "stream_end", chat_id: "chat-r5" });
        fake.emit("chat-r5", {
          event: "reasoning_delta",
          chat_id: "chat-r5",
          text: "This reasoning arrived after the answer stream.",
        });
        fake.emit("chat-r5", { event: "reasoning_end", chat_id: "chat-r5" });
      });

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[0].content).toBe("hi~");
      expect(result.current.messages[0].reasoning).toBeUndefined();
      expect(result.current.messages[1].content).toBe("");
      expect(result.current.messages[1].reasoning).toBe(
        "This reasoning arrived after the answer stream.",
      );
      expect(result.current.messages[1].reasoningStreaming).toBe(false);
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-r5b", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-r5b", {
          event: "reasoning_delta",
          chat_id: "chat-r5b",
          text: "Plan first.",
        });
        fake.emit("chat-r5b", {
          event: "delta",
          chat_id: "chat-r5b",
          text: "Visible progress.",
        });
        fake.emit("chat-r5b", {
          event: "reasoning_delta",
          chat_id: "chat-r5b",
          text: "Think again.",
        });
        fake.emit("chat-r5b", {
          event: "delta",
          chat_id: "chat-r5b",
          text: "Final visible text.",
        });
      });

      await flushStreamFrame();

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        reasoning: "Plan first.",
        content: "Visible progress.",
      });
      expect(result.current.messages[1]).toMatchObject({
        role: "assistant",
        reasoning: "Think again.",
        content: "Final visible text.",
      });
      expect(result.current.messages[1].activitySegmentId).not.toBe(
        result.current.messages[0].activitySegmentId,
      );
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const initialMessages = [
        {
          id: "a-prev",
          role: "assistant" as const,
          content: "Previous answer.",
          reasoning: "Previous thought.",
          createdAt: Date.now(),
        },
        {
          id: "u-next",
          role: "user" as const,
          content: "Next question",
          createdAt: Date.now(),
        },
      ];
      const { result } = renderHook(
        () => useNanobotStream("chat-r6", initialMessages),
        { wrapper: wrap(fake.client) },
      );

      act(() => {
        fake.emit("chat-r6", {
          event: "reasoning_delta",
          chat_id: "chat-r6",
          text: "New turn thinking.",
        });
      });

      await flushStreamFrame();

      expect(result.current.messages).toHaveLength(3);
      expect(result.current.messages[0].reasoning).toBe("Previous thought.");
      expect(result.current.messages[2].role).toBe("assistant");
      expect(result.current.messages[2].content).toBe("");
      expect(result.current.messages[2].reasoning).toBe("New turn thinking.");
      expect(result.current.messages[2].reasoningStreaming).toBe(true);
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-r7", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-r7", {
          event: "reasoning_delta",
          chat_id: "chat-r7",
          text: "First reasoning.",
        });
        fake.emit("chat-r7", { event: "reasoning_end", chat_id: "chat-r7" });
        fake.emit("chat-r7", {
          event: "message",
          chat_id: "chat-r7",
          text: "web_search({\"query\":\"OpenClaw\"})",
          kind: "tool_hint",
        });
        fake.emit("chat-r7", {
          event: "reasoning_delta",
          chat_id: "chat-r7",
          text: "Second reasoning.",
        });
      });

      await flushStreamFrame();

      expect(result.current.messages).toHaveLength(3);
      expect(result.current.messages.map((m) => m.kind ?? "message")).toEqual([
        "message",
        "trace",
        "message",
      ]);
      expect(result.current.messages[0].reasoning).toBe("First reasoning.");
      expect(result.current.messages[1].traces).toEqual([
        "web_search({\"query\":\"OpenClaw\"})",
      ]);
      expect(result.current.messages[2].reasoning).toBe("Second reasoning.");
    });
  });

  it("preserves closed and reasoning-only slices, tool-call reasoning order, non-streamed answer absorption, and next-turn sends", async () => {
    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-r8", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-r8", {
          event: "reasoning_delta",
          chat_id: "chat-r8",
          text: "First reasoning.",
          turn_id: "turn-r8",
          turn_phase: "reasoning",
          turn_seq: 1,
        });
        fake.emit("chat-r8", {
          event: "reasoning_end",
          chat_id: "chat-r8",
          turn_id: "turn-r8",
          turn_phase: "reasoning",
          turn_seq: 2,
        });
        fake.emit("chat-r8", {
          event: "reasoning_delta",
          chat_id: "chat-r8",
          text: "Second reasoning.",
          turn_id: "turn-r8",
          turn_phase: "reasoning",
          turn_seq: 3,
        });
        fake.emit("chat-r8", {
          event: "reasoning_end",
          chat_id: "chat-r8",
          turn_id: "turn-r8",
          turn_phase: "reasoning",
          turn_seq: 4,
        });
        fake.emit("chat-r8", {
          event: "message",
          chat_id: "chat-r8",
          text: "Final answer.",
          turn_id: "turn-r8",
          turn_phase: "answer",
          turn_seq: 5,
        });
        fake.emit("chat-r8", {
          event: "turn_end",
          chat_id: "chat-r8",
          turn_id: "turn-r8",
          turn_phase: "complete",
          turn_seq: 6,
        });
      });

      await flushStreamFrame();

      expect(result.current.messages.map((message) => ({
        reasoning: message.reasoning,
        content: message.content,
      }))).toEqual([
        { reasoning: "First reasoning.", content: "" },
        { reasoning: "Second reasoning.", content: "Final answer." },
      ]);

      const units = normalizeActivityTimeline(result.current.messages);
      expect(units).toHaveLength(2);
      expect(units[0].type === "activity" ? units[0].messages.map((message) => (
        message.reasoning || message.traces?.[0]
      )) : []).toEqual([
        "First reasoning.",
        "Second reasoning.",
      ]);
      expect(units[1]).toMatchObject({
        type: "message",
        message: { content: "Final answer." },
      });
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-tool-reasoning", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-tool-reasoning", {
          event: "reasoning_delta",
          chat_id: "chat-tool-reasoning",
          text: "I should search first.",
        });
        fake.emit("chat-tool-reasoning", {
          event: "reasoning_end",
          chat_id: "chat-tool-reasoning",
        });
        fake.emit("chat-tool-reasoning", {
          event: "message",
          chat_id: "chat-tool-reasoning",
          text: "web_search({\"query\":\"hermes\"})",
          kind: "tool_hint",
        });
        fake.emit("chat-tool-reasoning", {
          event: "turn_end",
          chat_id: "chat-tool-reasoning",
        });
      });

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "",
        reasoning: "I should search first.",
        reasoningStreaming: false,
        isStreaming: false,
      });
      expect(result.current.messages[1]).toMatchObject({
        role: "tool",
        kind: "trace",
        traces: ["web_search({\"query\":\"hermes\"})"],
      });
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-final-reasoning", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-final-reasoning", {
          event: "message",
          chat_id: "chat-final-reasoning",
          text: "web_search({\"query\":\"hermes\"})",
          kind: "tool_hint",
        });
        fake.emit("chat-final-reasoning", {
          event: "reasoning_delta",
          chat_id: "chat-final-reasoning",
          text: "Got results; now summarize.",
        });
        fake.emit("chat-final-reasoning", {
          event: "reasoning_end",
          chat_id: "chat-final-reasoning",
        });
        fake.emit("chat-final-reasoning", {
          event: "message",
          chat_id: "chat-final-reasoning",
          text: "Hermes is an open-source agent project.",
        });
        fake.emit("chat-final-reasoning", {
          event: "turn_end",
          chat_id: "chat-final-reasoning",
        });
      });

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[0]).toMatchObject({
        role: "tool",
        kind: "trace",
      });
      expect(result.current.messages[1]).toMatchObject({
        role: "assistant",
        content: "Hermes is an open-source agent project.",
        reasoning: "Got results; now summarize.",
        reasoningStreaming: false,
        isStreaming: false,
      });
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-empty-thinking", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-empty-thinking", {
          event: "reasoning_delta",
          chat_id: "chat-empty-thinking",
          text: "thinking without final text",
        });
        fake.emit("chat-empty-thinking", {
          event: "reasoning_end",
          chat_id: "chat-empty-thinking",
        });
        fake.emit("chat-empty-thinking", {
          event: "turn_end",
          chat_id: "chat-empty-thinking",
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        content: "",
        reasoning: "thinking without final text",
        reasoningStreaming: false,
        isStreaming: false,
      });
      expect(result.current.isStreaming).toBe(false);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const initialMessages = [
        {
          id: "stale-thinking",
          role: "assistant" as const,
          content: "",
          reasoning: "leftover thinking",
          reasoningStreaming: false,
          createdAt: Date.now(),
        },
      ];
      const { result } = renderHook(
        () => useNanobotStream("chat-stale-thinking", initialMessages),
        { wrapper: wrap(fake.client) },
      );

      act(() => {
        result.current.send("fine");
      });

      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[0]).toMatchObject({
        role: "assistant",
        reasoning: "leftover thinking",
      });
      expect(result.current.messages[1].role).toBe("user");
      expect(result.current.messages[1].content).toBe("fine");
      expect(result.current.messages[1].turnId).toEqual(expect.any(String));
      expect(result.current.messages[1].turnPhase).toBe("user");
      expect(result.current.messages[1].deliveryStatus).toBe("sending");
    });
  });

  it("submits optimistic user turns with turn identity, acceptance acks, quoted context, and outbound-only automation intent", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-submitted-turn", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );

      const submitted: { current: ReturnType<typeof result.current.send> } = { current: null };
      act(() => {
        submitted.current = result.current.send("bind the camera");
      });

      expect(submitted.current).not.toBeNull();
      expect(submitted.current?.sideChannel).toBe(false);
      expect(result.current.messages[0]).toMatchObject({
        turnId: submitted.current?.turnId,
        role: "user",
      });
      expect(fake.client.sendMessage).toHaveBeenCalledWith(
        "chat-submitted-turn",
        "bind the camera",
        undefined,
        expect.objectContaining({ turnId: submitted.current?.turnId }),
      );
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-accept-one", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );
      let submitted: ReturnType<typeof result.current.send> = null;
      act(() => {
        submitted = result.current.send("hello");
      });

      act(() => {
        fake.emit("chat-accept-one", {
          event: "message_accepted",
          chat_id: "chat-accept-one",
          turn_id: submitted!.turnId,
        });
      });

      expect(result.current.messages).toEqual([
        expect.objectContaining({
          turnId: submitted!.turnId,
          deliveryStatus: "accepted",
        }),
      ]);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-quote", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        result.current.send("What about this?", undefined, {
          quotedContext: "selected assistant excerpt",
        });
      });

      const expectedContent = "> [!QUOTE]\n> selected assistant excerpt\n\nWhat about this?";
      expect(result.current.messages[0].content).toBe(expectedContent);
      const outbound = fake.client.sendMessage.mock.calls.at(-1)!;
      expect(outbound[1]).toBe(expectedContent);
      expect(outbound[3]).not.toHaveProperty("quotedContext");
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-automation", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });
      act(() => {
        result.current.send("每天八点提醒我喝水", undefined, { intent: "create_automation" });
      });
      expect(result.current.messages[0].content).toBe("每天八点提醒我喝水");
      expect(result.current.messages[0]).not.toHaveProperty("intent");
      expect(fake.client.sendMessage).toHaveBeenCalledWith(
        "chat-automation",
        "每天八点提醒我喝水",
        undefined,
        expect.objectContaining({ intent: "create_automation", turnId: expect.any(String) }),
      );
    });
  });

  it("tracks live waiting_for_model hints through request consumption, stop, cancellation, and disconnect", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const chat = "chat-processing";
      const { result } = renderHook(() => useNanobotStream(chat, EMPTY_MESSAGES), { wrapper: wrap(fake.client) });
      const peerInput = (id: string, waiting = false) => fake.emit(chat, {
        event: "user_message", chat_id: chat, turn_id: id, input_id: `user:${id}`,
        starts_turn: !waiting, text: "identical prompt", ...(waiting ? { waiting_for_model: true } : {}),
      });
      let sequence = 0;
      const request = (id: string, phase: "started" | "completed" = "started") => fake.emit(chat, {
        event: "model_request", chat_id: chat, turn_id: "first", request_id: id, run_id: "run",
        sequence: ++sequence, phase, response_input_ids: [`user:${id}`],
      });
      const state = (id: string) => result.current.messages.find((row) => row.inputId === `user:${id}`)?.processingStatus;
      act(() => {
        peerInput("first");
        peerInput("followup", true);
        request("first");
        request("first", "completed");
      });
      expect(state("first")).toBeUndefined();
      expect(state("followup")).toBe("pending");
      act(() => request("followup"));
      expect(state("followup")).toBe("consumed");

      act(() => {
        request("late-echo");
        peerInput("late-echo", true);
      });
      expect(state("late-echo")).toBeUndefined();
    });

    for (const event of ["stop", "cancelled by another tab", "disconnect"] as const) {
      runSyncScenario(() => {
        const fake = fakeClient();
        const chat = "chat-processing";
        const { result } = renderHook(() => useNanobotStream(chat, EMPTY_MESSAGES), { wrapper: wrap(fake.client) });
        let turnId = "";
        act(() => { turnId = result.current.send("follow-up")!.turnId; });
        act(() => fake.emit(chat, {
          event: "message_accepted", chat_id: chat, turn_id: turnId, active_turn_id: "active", waiting_for_model: true,
        }));
        expect(result.current.messages[0], `event=${event}`).toMatchObject({ processingStatus: "pending", deliveryStatus: "accepted" });
        act(() => {
          if (event === "stop") result.current.stop();
          else if (event === "disconnect") fake.emitStatus("reconnecting");
          else fake.emit(chat, { event: "turn_end", chat_id: chat, turn_id: "active", outcome: "cancelled" });
        });
        expect(result.current.messages[0], `event=${event}`).toMatchObject({ content: "follow-up", deliveryStatus: "accepted" });
        expect(result.current.messages[0].processingStatus, `event=${event}`).toBe(event === "stop" ? "pending" : undefined);
      });
    }
  });

  it("projects remote and cross-session user inputs once without interrupting an active answer stream", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-shared", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );
      const event: InboundEvent = {
        event: "user_message",
        chat_id: "chat-shared",
        text: "hello from terminal A",
        turn_id: "remote-turn",
        active_turn_id: "remote-turn",
        starts_turn: true,
        started_at: 1_700_000_000,
        media_urls: [{ kind: "file", url: "/api/media/sig/report", name: "report.pdf" }],
        cli_apps: [{ name: "drawio", display_name: "Draw.io" }],
        mcp_presets: [{ name: "github", display_name: "GitHub" }],
        session_mentions: [{
          name: "pricing",
          session_key: "websocket:pricing",
          title: "Pricing",
        }],
      };

      act(() => {
        fake.emit("chat-shared", event);
        fake.emit("chat-shared", event);
      });

      expect(result.current.messages).toEqual([
        expect.objectContaining({
          role: "user",
          content: "hello from terminal A",
          turnId: "remote-turn",
          deliveryStatus: "accepted",
          createdAt: expect.any(Number),
          media: [{ kind: "file", url: "/api/media/sig/report", name: "report.pdf" }],
          cliApps: [{ name: "drawio", display_name: "Draw.io" }],
          mcpPresets: [{ name: "github", display_name: "GitHub" }],
          sessionMentions: [{
            name: "pricing",
            session_key: "websocket:pricing",
            title: "Pricing",
          }],
        }),
      ]);
      expect(result.current.isStreaming).toBe(true);
      expect(result.current.runStartedAt).toBe(1_700_000_000);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-live-input", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) });
      act(() => {
        fake.emit("chat-live-input", { event: "delta", chat_id: "chat-live-input", stream_id: "answer", text: "first" });
        fake.emit("chat-live-input", { event: "user_message", chat_id: "chat-live-input", turn_id: "queued", text: "next", starts_turn: false });
        fake.emit("chat-live-input", { event: "delta", chat_id: "chat-live-input", stream_id: "answer", text: " second" });
        fake.emit("chat-live-input", { event: "stream_end", chat_id: "chat-live-input", stream_id: "answer", resuming: true });
      });
      expect(result.current.messages.filter((row) => row.role === "assistant").map((row) => row.content)).toEqual(["first second"]);
      expect(result.current.messages.filter((row) => row.role === "user").map((row) => row.content)).toEqual(["next"]);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const original: UIMessage[] = [{ id: "original", inputId: "user:original", role: "user", content: "original", createdAt: 1 }];
      const { result } = renderHook(
        () => useNanobotStream("chat-target", original),
        { wrapper: wrap(fake.client) },
      );
      const event: InboundEvent = {
        event: "user_message",
        chat_id: "chat-target",
        text: "Please review this.",
        input_id: "session-message:message-1",
        created_at_ms: 1_700_000_000_123,
        starts_turn: false,
        provenance: {
          session_message: {
            message_id: "message-1",
            session: {
              id: "handle_0123456789abcdef0123456789abcdef",
              name: "mira-0123456789",
            },
          },
        },
      };

      act(() => {
        fake.emit("chat-target", { event: "delta", chat_id: "chat-target", text: "Original",
          stream_id: "original-answer", response_input_ids: ["user:original"] });
        fake.emit("chat-target", event);
        fake.emit("chat-target", event);
        fake.emit("chat-target", { event: "delta", chat_id: "chat-target", text: " answer",
          stream_id: "original-answer", response_input_ids: ["user:original"] });
        fake.emit("chat-target", { event: "stream_end", chat_id: "chat-target", stream_id: "original-answer",
          response_input_ids: ["user:original"], resuming: true });
      });
      expect(userPromptAnchors(result.current.messages).map((prompt) => prompt.answerPreview)).toEqual(["Original answer", ""]);
      expect(result.current.messages.filter((row) => row.role === "assistant")).toHaveLength(1);
      expect(result.current.messages.filter((row) => row.sessionMessage)).toEqual([expect.objectContaining({
        id: "session-message:message-1",
        inputId: "session-message:message-1",
        role: "user",
        content: "Please review this.",
        createdAt: 1_700_000_000_123,
        sessionMessage: event.provenance?.session_message,
      })]);
      expect(result.current.isStreaming).toBe(true);
      act(() => fake.emit("chat-target", { event: "message", chat_id: "chat-target", text: "Review answer",
        response_input_ids: ["session-message:message-1"] }));
      expect(userPromptAnchors(result.current.messages).map((prompt) => prompt.answerPreview)).toEqual(["Original answer", "Review answer"]);
    });
  });

  it("handles correlated turn rejections for queued, newer, sole, and replayed error frames", async () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-reject-one", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );
      let first: ReturnType<typeof result.current.send> = null;
      let second: ReturnType<typeof result.current.send> = null;
      act(() => {
        first = result.current.send("first");
        second = result.current.send("second");
        fake.setUnsettled("chat-reject-one", true);
      });

      act(() => {
        fake.emitError({
          kind: "turn_rejected",
          detail: "message_rejected",
          chatId: "chat-reject-one",
          turnId: first!.turnId,
        });
      });

      expect(result.current.messages).toEqual([
        expect.objectContaining({
          turnId: first!.turnId,
          content: "first",
          deliveryStatus: "failed",
          deliveryErrorKind: "turn_rejected",
        }),
        expect.objectContaining({
          turnId: second!.turnId,
          content: "second",
          deliveryStatus: "sending",
        }),
      ]);
      expect(result.current.isStreaming).toBe(true);
      expect(result.current.streamError).toMatchObject({
        kind: "turn_rejected",
        turnId: first!.turnId,
      });
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-reject-new", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );
      let first: ReturnType<typeof result.current.send> = null;
      let second: ReturnType<typeof result.current.send> = null;
      act(() => {
        first = result.current.send("first");
        fake.emit("chat-reject-new", {
          event: "goal_status",
          chat_id: "chat-reject-new",
          status: "running",
          started_at: 1234,
          turn_id: first!.turnId,
        });
        second = result.current.send("second");
      });

      act(() => {
        fake.emitError({
          kind: "turn_rejected",
          detail: "attachment_rejected",
          chatId: "chat-reject-new",
          turnId: second!.turnId,
        });
      });

      expect(result.current.messages).toEqual([
        expect.objectContaining({
          turnId: first!.turnId,
          deliveryStatus: "accepted",
        }),
        expect.objectContaining({
          turnId: second!.turnId,
          deliveryStatus: "failed",
        }),
      ]);
      expect(result.current.runStartedAt).toBe(1234);
      expect(result.current.isStreaming).toBe(true);
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-reject-only", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );
      let submitted: ReturnType<typeof result.current.send> = null;
      act(() => {
        submitted = result.current.send("only");
        fake.emit("chat-reject-only", {
          event: "delta",
          chat_id: "chat-reject-only",
          turn_id: submitted!.turnId,
          text: "must not survive",
        });
      });

      act(() => {
        fake.emitError({
          kind: "turn_rejected",
          detail: "access_denied",
          chatId: "chat-reject-only",
          turnId: submitted!.turnId,
        });
      });
      await flushStreamFrame();

      expect(result.current.messages).toEqual([
        expect.objectContaining({
          turnId: submitted!.turnId,
          deliveryStatus: "failed",
          deliveryErrorKind: "turn_rejected",
        }),
      ]);
      expect(result.current.runStartedAt).toBeNull();
      expect(result.current.isStreaming).toBe(false);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-replayed-reject", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );
      let submitted: ReturnType<typeof result.current.send> = null;
      act(() => {
        submitted = result.current.send("queued optimistic row");
      });

      act(() => {
        fake.emit("chat-replayed-reject", {
          event: "error",
          detail: "message_rejected",
          reason: "policy",
          chat_id: "chat-replayed-reject",
          turn_id: submitted!.turnId,
        });
      });

      expect(result.current.messages).toEqual([
        expect.objectContaining({
          turnId: submitted!.turnId,
          deliveryStatus: "failed",
        }),
      ]);
      expect(result.current.streamError).toMatchObject({
        kind: "turn_rejected",
        chatId: "chat-replayed-reject",
        turnId: submitted!.turnId,
      });
    });
  });

  it("scopes cross-chat, uncorrelated 1009, and side-channel rejection errors without disrupting active runs", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-visible", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );
      let submitted: ReturnType<typeof result.current.send> = null;
      act(() => {
        submitted = result.current.send("stay");
      });

      act(() => {
        fake.emitError({
          kind: "turn_rejected",
          detail: "message_rejected",
          chatId: "chat-background",
          turnId: submitted!.turnId,
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].content).toBe("stay");
      expect(result.current.streamError).toBeNull();
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-generic-1009", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );
      act(() => {
        result.current.send("stay visible");
        fake.emitError({ kind: "message_too_big" });
      });

      expect(result.current.messages).toEqual([
        expect.objectContaining({ role: "user", content: "stay visible" }),
      ]);
      expect(result.current.streamError).toEqual({ kind: "message_too_big" });
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(
        () => useNanobotStream("chat-side-reject", EMPTY_MESSAGES),
        { wrapper: wrap(fake.client) },
      );
      let main: ReturnType<typeof result.current.send> = null;
      let side: ReturnType<typeof result.current.send> = null;
      act(() => {
        main = result.current.send("main");
        fake.emit("chat-side-reject", {
          event: "goal_status",
          chat_id: "chat-side-reject",
          status: "running",
          started_at: 9876,
          turn_id: main!.turnId,
        });
        side = result.current.send("guidance", undefined, { sideChannel: true });
      });

      act(() => {
        fake.emitError({
          kind: "turn_rejected",
          detail: "message_rejected",
          chatId: "chat-side-reject",
          turnId: side!.turnId,
        });
      });

      expect(result.current.messages).toEqual([
        expect.objectContaining({
          turnId: main!.turnId,
          deliveryStatus: "accepted",
        }),
        expect.objectContaining({
          turnId: side!.turnId,
          deliveryStatus: "failed",
        }),
      ]);
      expect(result.current.runStartedAt).toBe(9876);
      expect(result.current.isStreaming).toBe(true);
    });
  });

  it("tracks optimistic user file/video attachments and reconciles accepted upload and local reference URLs", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-file-send", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });
      const attachment = {
        media: {
          data_url: "data:application/pdf;base64,JVBERi0xLjQ=",
          name: "report.pdf",
        },
        preview: {
          kind: "file" as const,
          url: "data:application/pdf;base64,JVBERi0xLjQ=",
          name: "report.pdf",
        },
      };

      act(() => {
        result.current.send("summarize", [attachment]);
      });

      expect(result.current.messages[0].media).toEqual([attachment.preview]);
      expect(result.current.messages[0].images).toBeUndefined();
      expect(fake.client.sendAttachments).toHaveBeenCalledWith(
        "chat-file-send",
        "summarize",
        [attachment.media],
        expect.objectContaining({ turnId: expect.any(String) }),
      );
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("uploaded-video", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });
      act(() => {
        result.current.send("watch", [{
          media: { data_url: "data:video/webm;base64,AAAA", name: "clip.webm" },
          preview: { kind: "video", url: "data:video/webm;base64,AAAA", name: "clip.webm" },
        }]);
      });
      const optimistic = result.current.messages[0];
      expect(optimistic.media).toEqual([{ kind: "video", name: "clip.webm" }]);
      const media = [{ kind: "video" as const, url: "/api/media/sig/upload", name: "clip.webm" }];
      act(() => fake.emit("uploaded-video", {
        event: "message_accepted", chat_id: "uploaded-video",
        turn_id: optimistic.turnId!, starts_turn: true, media_urls: media,
      }));
      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0]).toMatchObject({ id: optimistic.id, media, deliveryStatus: "accepted" });
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("local-video", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });
      act(() => {
        result.current.send("watch", [{
          media: { path: "/project/video.mp4", name: "video.mp4" },
          preview: { kind: "video", url: "", name: "video.mp4" },
        }]);
      });
      const optimistic = result.current.messages[0];
      const media = [{ kind: "video" as const, url: "/api/media/sig/local-video", name: "video.mp4" }];
      act(() => fake.emit("local-video", {
        event: "user_message", chat_id: "local-video", text: "watch",
        turn_id: optimistic.turnId!, starts_turn: true, media_urls: media,
      }));
      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0]).toMatchObject({ id: optimistic.id, media, deliveryStatus: "accepted" });
    });
  });

  it("attaches and classifies assistant media_urls and keeps subsequent streamed confirmations separate", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-m", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-m", {
          event: "message",
          chat_id: "chat-m",
          text: "video ready",
          media_urls: [{ url: "/api/media/sig/payload", name: "demo.mp4" }],
        });
      });

      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0].media).toEqual([
        { kind: "video", url: "/api/media/sig/payload", name: "demo.mp4" },
      ]);
    });

    for (const { name, kind, url } of [
      { name: "index.html", kind: "file", url: "/api/media/sig/html" },
      { name: "growth.svg", kind: "image", url: "/api/media/sig/svg" },
    ]) {
      runSyncScenario(() => {
        const fake = fakeClient();
        const { result } = renderHook(() => useNanobotStream("chat-media", EMPTY_MESSAGES), {
          wrapper: wrap(fake.client),
        });

        act(() => {
          fake.emit("chat-media", {
            event: "message",
            chat_id: "chat-media",
            text: "media ready",
            media_urls: [{ url, name }],
          });
        });

        expect(result.current.messages[0].media, `name=${name}`).toEqual([{ kind, url, name }]);
      });
    }

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-mislabelled-html", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      const media = {
        kind: "image", url: "/api/media/sig/html", name: "index.html",
      } satisfies UIMediaAttachment;
      act(() => {
        fake.emit("chat-mislabelled-html", {
          event: "message",
          chat_id: "chat-mislabelled-html",
          text: "file ready",
          media_urls: [media],
        });
      });

      expect(result.current.messages[0].media).toEqual([
        { kind: "file", url: "/api/media/sig/html", name: "index.html" },
      ]);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-img-result", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-img-result", {
          event: "message",
          chat_id: "chat-img-result",
          text: "image ready",
          media_urls: [{ url: "/api/media/sig/image", name: "generated.png" }],
        });
        fake.emit("chat-img-result", {
          event: "delta",
          chat_id: "chat-img-result",
          text: "发送成功",
        });
        fake.emit("chat-img-result", {
          event: "stream_end",
          chat_id: "chat-img-result",
        });
        fake.emit("chat-img-result", {
          event: "turn_end",
          chat_id: "chat-img-result",
        });
      });

      expect(result.current.messages.map((row) => row.content)).toEqual(["image ready", "发送成功"]);
      expect(result.current.messages[0].media).toHaveLength(1);
    });
  });

  it("handles stop deduplication, bang user-shell output, and guided continueActiveTurn runs", async () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-stop", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        result.current.send("long task");
      });
      expect(result.current.messages).toHaveLength(1);
      expect(result.current.isStreaming).toBe(true);

      act(() => {
        result.current.stop();
      });

      expect(fake.client.sendMessage).toHaveBeenLastCalledWith("chat-stop", "/stop");
      expect(result.current.stopPending).toBe(true);
      expect(result.current.isStreaming).toBe(true);
      act(() => result.current.stop());
      expect(fake.client.sendMessage.mock.calls.filter(([, content]) => content === "/stop")).toHaveLength(1);
      expect(result.current.messages).toHaveLength(1);
      const turnId = result.current.messages[0].turnId!;
      act(() => fake.emit("chat-stop", { event: "turn_end", chat_id: "chat-stop", turn_id: turnId, outcome: "cancelled" }));
      expect(result.current.stopPending).toBe(false);
      expect(result.current.isStreaming).toBe(false);
      expect(result.current.messages).toMatchObject([
        { role: "user", content: "long task" },
        { role: "system", kind: "turn_stopped", turnId },
      ]);
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("shell", EMPTY_MESSAGES), { wrapper: wrap(fake.client) });
      act(() => { result.current.send("long task"); });
      const activeTurnId = fake.client.sendMessage.mock.calls.at(-1)![3]!.turnId!;
      act(() => { fake.emit("shell", { event: "delta", chat_id: "shell", text: "first ", turn_id: activeTurnId, stream_id: "answer" }); });
      await flushStreamFrame();
      const answerId = result.current.messages.find((row) => row.role === "assistant")!.id;
      let shell!: ReturnType<typeof result.current.send>;
      act(() => { shell = result.current.send("!pwd", undefined, { sideChannel: true, userShell: true }); });
      expect(fake.client.sendUserShellCommand).toHaveBeenCalledWith("shell", "!pwd", expect.objectContaining({ turnId: shell!.turnId, startsNewRun: false }));
      expect(fake.client.sendMessage).toHaveBeenCalledOnce();
      act(() => {
        fake.emit("shell", { event: "message_accepted", chat_id: "shell", turn_id: shell!.turnId, starts_turn: false, active_turn_id: activeTurnId });
        fake.emit("shell", { event: "message", chat_id: "shell", text: "```text\nPath\n----\n```", turn_id: shell!.turnId });
      });
      await shell!.delivery;
      expect(result.current.isStreaming).toBe(true);
      act(() => { fake.emit("shell", { event: "delta", chat_id: "shell", text: "last", turn_id: activeTurnId, stream_id: "answer" }); });
      await flushStreamFrame();
      expect(result.current.messages.find((row) => row.id === answerId)).toMatchObject({ content: "first last", isStreaming: true });
      const shellAnswer = result.current.messages.find((row) => row.turnId === shell!.turnId && row.role === "assistant");
      expect(shellAnswer).toMatchObject({ content: "```text\nPath\n----\n```" });
      expect(Boolean(shellAnswer!.isStreaming)).toBe(false);
      act(() => { fake.emit("shell", { event: "turn_end", chat_id: "shell", turn_id: activeTurnId }); });
      expect(result.current.isStreaming).toBe(false);
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-guide", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        result.current.send("research this");
      });
      const activeTurnId = fake.client.sendMessage.mock.calls.at(-1)![3]?.turnId;

      act(() => {
        fake.emit("chat-guide", {
          event: "delta",
          chat_id: "chat-guide",
          text: "Initial findings",
          turn_id: activeTurnId,
        });
      });
      await flushStreamFrame();

      act(() => {
        result.current.send("focus on primary sources", undefined, {
          continueActiveTurn: true,
        });
      });

      const guideCall = fake.client.sendMessage.mock.calls.at(-1)!;
      expect(guideCall[3]).not.toHaveProperty("continueActiveTurn");
      expect(guideCall[3]).toMatchObject({ startsNewRun: false });
      expect(result.current.messages.map((message) => message.content)).toEqual([
        "research this",
        "Initial findings",
        "focus on primary sources",
      ]);

      act(() => {
        fake.emit("chat-guide", {
          event: "stream_end",
          chat_id: "chat-guide",
          text: "Initial findings",
          resuming: true,
          turn_id: activeTurnId,
        });
      });

      expect(result.current.isStreaming).toBe(true);
      expect(result.current.messages).toHaveLength(3);
      expect(result.current.messages[1]).toMatchObject({
        content: "Initial findings",
        isStreaming: true,
      });

      act(() => {
        fake.emit("chat-guide", {
          event: "delta",
          chat_id: "chat-guide",
          text: "Updated with primary sources",
          turn_id: activeTurnId,
        });
      });
      await flushStreamFrame();

      expect(result.current.messages.map((message) => message.content)).toEqual([
        "research this",
        "Initial findings",
        "focus on primary sources",
        "Updated with primary sources",
      ]);
      expect(result.current.messages[3]).toMatchObject({ isStreaming: true });

      act(() => {
        fake.emit("chat-guide", {
          event: "turn_end",
          chat_id: "chat-guide",
          turn_id: activeTurnId,
        });
      });

      expect(result.current.isStreaming).toBe(false);
      expect(result.current.messages.every((message) => !message.isStreaming)).toBe(true);
    });
  });

  it("handles side-channel slash commands, finalizeActiveTurn, mid-turn replies, and deferred side-channel completions", async () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-status", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        result.current.send("/status", undefined, { sideChannel: true });
      });

      const call = fake.client.sendMessage.mock.calls.at(-1)!;
      const turnId = call[3]?.turnId;
      expect(call[3]).not.toHaveProperty("sideChannel");
      expect(call[3]).toMatchObject({ startsNewRun: false });
      expect(result.current.isStreaming).toBe(false);

      act(() => {
        fake.emit("chat-status", {
          event: "message",
          chat_id: "chat-status",
          text: "status reply",
          turn_id: turnId,
        });
      });

      expect(result.current.isStreaming).toBe(false);
      expect(result.current.messages.map((message) => message.content)).toEqual([
        "/status",
        "status reply",
      ]);
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-new", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        result.current.send("long task");
      });
      const activeTurnId = fake.client.sendMessage.mock.calls.at(-1)![3]?.turnId;

      act(() => {
        fake.emit("chat-new", {
          event: "delta",
          chat_id: "chat-new",
          text: "partial answer",
          turn_id: activeTurnId,
        });
      });
      await flushStreamFrame();

      expect(result.current.isStreaming).toBe(true);
      expect(result.current.messages.find((message) => message.content === "partial answer"))
        .toMatchObject({ isStreaming: true });

      act(() => {
        result.current.send("/new", undefined, {
          sideChannel: true,
          finalizeActiveTurn: true,
        });
      });

      const newCall = fake.client.sendMessage.mock.calls.at(-1)!;
      expect(newCall[3]).not.toHaveProperty("sideChannel");
      expect(newCall[3]).not.toHaveProperty("finalizeActiveTurn");
      expect(result.current.isStreaming).toBe(false);
      expect(result.current.messages.find((message) => message.content === "partial answer"))
        .toMatchObject({ isStreaming: false });

      act(() => {
        fake.emit("chat-new", {
          event: "message",
          chat_id: "chat-new",
          text: "New session started.",
          turn_id: newCall[3]?.turnId,
        });
      });

      expect(result.current.isStreaming).toBe(false);
      expect(result.current.messages.map((message) => message.content)).toEqual([
        "long task",
        "partial answer",
        "/new",
        "New session started.",
      ]);
    });

    runSyncScenario(() => {
      vi.useFakeTimers();
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-status-loop", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        result.current.send("write normally");
      });
      const promptTurnId = fake.client.sendMessage.mock.calls.at(-1)![3]?.turnId;

      act(() => {
        fake.emit("chat-status-loop", {
          event: "stream_end",
          chat_id: "chat-status-loop",
          text: "done",
          turn_id: promptTurnId,
        });
      });

      act(() => {
        result.current.send("/status", undefined, { sideChannel: true });
      });
      const statusTurnId = fake.client.sendMessage.mock.calls.at(-1)![3]?.turnId;

      act(() => {
        fake.emit("chat-status-loop", {
          event: "message",
          chat_id: "chat-status-loop",
          text: "status reply",
          turn_id: statusTurnId,
        });
      });

      expect(result.current.isStreaming).toBe(true);

      act(() => {
        vi.advanceTimersByTime(1000);
      });

      expect(result.current.isStreaming).toBe(true);
      expect(result.current.messages.find((message) => message.content === "done")).toMatchObject({
        isStreaming: true,
      });

      act(() => {
        fake.emit("chat-status-loop", {
          event: "turn_end",
          chat_id: "chat-status-loop",
          turn_id: promptTurnId,
        });
      });

      expect(result.current.isStreaming).toBe(false);
      expect(result.current.messages.find((message) => message.content === "done")).toMatchObject({
        isStreaming: false,
      });
    });

    await runScenario(async () => {
      const fake = fakeClient();
      const chatId = "chat-dream";
      const { result } = renderHook(() => useNanobotStream(chatId, EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => { result.current.send("/dream", undefined, { sideChannel: true }); });
      const dreamTurnId = fake.client.sendMessage.mock.calls.at(-1)![3]?.turnId;
      act(() => {
        fake.emit(chatId, { event: "message", chat_id: chatId, text: "Dreaming...",
          turn_id: dreamTurnId, turn_seq: 1, side_channel: true });
        fake.emit(chatId, { event: "turn_end", chat_id: chatId, turn_id: dreamTurnId, turn_seq: 2 });
      });
      act(() => { result.current.send("write normally"); });
      const answerTurnId = fake.client.sendMessage.mock.calls.at(-1)![3]?.turnId;
      act(() => {
        fake.emit(chatId, { event: "delta", chat_id: chatId, text: "First half",
          turn_id: answerTurnId, turn_seq: 1, stream_id: "answer-1" });
      });
      await flushStreamFrame();
      const answerId = result.current.messages.find((message) => message.content === "First half")?.id;
      expect(answerId).toBeDefined();

      act(() => {
        fake.emit(chatId, { event: "message", chat_id: chatId, text: "Dream completed.",
          turn_id: "command-result:completion", turn_seq: 1, side_channel: true });
        fake.emit(chatId, { event: "delta", chat_id: chatId, text: " and second half",
          turn_id: answerTurnId, turn_seq: 2, stream_id: "answer-1" });
      });
      await flushStreamFrame();

      expect(result.current.messages.find((message) => message.id === answerId)?.content)
        .toBe("First half and second half");
      expect(result.current.messages.map((message) => message.content)).toContain("Dream completed.");
    });
  });

  it("tracks goal_status and goal_state per chat across idle, turn_end, and session switches", () => {
    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-g", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      expect(result.current.runStartedAt).toBeNull();
      expect(result.current.isStreaming).toBe(false);

      act(() => {
        fake.emit("chat-g", {
          event: "goal_status",
          chat_id: "chat-g",
          status: "running",
          started_at: 1700,
        });
      });
      expect(result.current.runStartedAt).toBe(1700);
      expect(result.current.isStreaming).toBe(true);

      act(() => {
        fake.emit("chat-g", {
          event: "goal_status",
          chat_id: "chat-g",
          status: "idle",
        });
      });
      expect(result.current.runStartedAt).toBeNull();
      expect(result.current.isStreaming).toBe(false);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-g", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-g", {
          event: "goal_status",
          chat_id: "chat-g",
          status: "running",
          started_at: 1700,
        });
      });
      expect(result.current.runStartedAt).toBe(1700);
      expect(result.current.isStreaming).toBe(true);

      act(() => {
        fake.emit("chat-g", {
          event: "turn_end",
          chat_id: "chat-g",
        });
      });
      expect(result.current.runStartedAt).toBeNull();
      expect(result.current.isStreaming).toBe(false);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result, rerender } = renderHook(
        ({ chatId }: { chatId: string }) => useNanobotStream(chatId, EMPTY_MESSAGES),
        {
          wrapper: wrap(fake.client),
          initialProps: { chatId: "chat-a" },
        },
      );

      act(() => {
        fake.emit("chat-a", {
          event: "goal_status",
          chat_id: "chat-a",
          status: "running",
          started_at: 4242,
        });
      });
      expect(result.current.runStartedAt).toBe(4242);
      expect(result.current.isStreaming).toBe(true);

      rerender({ chatId: "chat-b" });
      expect(result.current.runStartedAt).toBeNull();
      expect(result.current.isStreaming).toBe(false);

      act(() => {
        fake.emit("chat-a", {
          event: "goal_status",
          chat_id: "chat-a",
          status: "running",
          started_at: 9001,
        });
      });

      rerender({ chatId: "chat-a" });
      expect(result.current.runStartedAt).toBe(9001);
      expect(result.current.isStreaming).toBe(true);
    });

    runSyncScenario(() => {
      const fake = fakeClient();
      const { result, rerender } = renderHook(
        ({ chatId }: { chatId: string }) => useNanobotStream(chatId, EMPTY_MESSAGES),
        {
          wrapper: wrap(fake.client),
          initialProps: { chatId: "chat-a" },
        },
      );

      act(() => {
        fake.emit("chat-a", {
          event: "goal_state",
          chat_id: "chat-a",
          goal_state: { active: true, ui_summary: "Alpha" },
        });
      });
      expect(result.current.goalState).toEqual({ active: true, ui_summary: "Alpha" });

      act(() => {
        fake.emit("chat-b", {
          event: "goal_state",
          chat_id: "chat-b",
          goal_state: { active: true, objective: "Beta task" },
        });
      });

      rerender({ chatId: "chat-b" });
      expect(result.current.goalState).toEqual({ active: true, objective: "Beta task" });

      rerender({ chatId: "chat-a" });
      expect(result.current.goalState).toEqual({ active: true, ui_summary: "Alpha" });

      act(() => {
        fake.emit("chat-a", {
          event: "goal_state",
          chat_id: "chat-a",
          goal_state: { active: false },
        });
      });
      expect(result.current.goalState).toEqual({ active: false });
    });
  });

  it("clears retry status and exposes a terminal model failure at turn end", () => {
    runSyncScenario(() => {
      vi.spyOn(Date, "now").mockReturnValue(120_000);
      const fake = fakeClient();
      const { result } = renderHook(() => useNanobotStream("chat-retry", EMPTY_MESSAGES), {
        wrapper: wrap(fake.client),
      });

      act(() => {
        fake.emit("chat-retry", {
          event: "retry_status",
          chat_id: "chat-retry",
          turn_id: "turn-1",
          state: "waiting",
          attempt: 2,
          max_attempts: 4,
          error_kind: "connection",
          retry_after_s: 3.5,
        });
      });
      expect(result.current.retryStatus).toEqual({
        state: "waiting",
        attempt: 2,
        max_attempts: 4,
        error_kind: "connection",
        next_retry_at: 123.5,
        turn_id: "turn-1",
      });
      expect(result.current.isStreaming).toBe(true);

      act(() => {
        fake.emit("chat-retry", {
          event: "retry_status",
          chat_id: "chat-retry",
          turn_id: "turn-1",
          state: "cleared",
          attempt: 2,
          max_attempts: 4,
          error_kind: "connection",
        });
      });
      expect(result.current.retryStatus).toBeNull();

      act(() => {
        fake.emit("chat-retry", {
          event: "turn_end",
          chat_id: "chat-retry",
          turn_id: "turn-1",
          outcome: "failed",
          failure_kind: "model",
          failure_error_kind: "connection",
          failure_attempts: 4,
          failure_message: "Unlocalized server failure",
        });
      });
      expect(result.current.retryStatus).toBeNull();
      expect(result.current.isStreaming).toBe(false);
      expect(result.current.streamError).toEqual({
        kind: "model_request_failed",
        chatId: "chat-retry",
        turnId: "turn-1",
        errorKind: "connection",
        attempts: 4,
      });
    });
  });
});

describe("live canonical event projection", () => {
  it("matches all shared live canonical event projection fixtures", () => {
    for (const fixtureCase of PROJECTION_FIXTURE_CASES) {
      runSyncScenario(() => {
        vi.spyOn(Date, "now").mockReturnValue(0);
        const fake = fakeClient();
        const { result } = renderHook(
          () => useNanobotStream(fixtureCase.chat_id, fixtureCase.initial_messages),
          { wrapper: wrap(fake.client) },
        );

        for (const event of fixtureCase.live_events) {
          act(() => {
            if ("turn_id" in event && event.turn_id
              && fake.client.getRunTurnId(fixtureCase.chat_id) !== event.turn_id) {
              fake.emit(fixtureCase.chat_id, {
                event: "goal_status", chat_id: fixtureCase.chat_id,
                turn_id: event.turn_id, status: "running", started_at: 0,
              });
            }
            fake.emit(fixtureCase.chat_id, event);
          });
        }

        expect(normalizeProjection(result.current.messages), `fixture=${fixtureCase.name}`)
          .toEqual(fixtureCase.expected);
      });
    }
  });

  it("keeps continuation reasoning before its answer across frames with and without text snapshots", async () => {
    const fixture = PROJECTION_FIXTURE_CASES.find(
      (candidate) => candidate.name === "length_continuation_reasoning_then_new_recovery_turn",
    )!;
    for (const snapshots of [true, false]) {
      await runScenario(async () => {
        const fake = fakeClient();
        const { result } = renderHook(
          () => useNanobotStream(fixture.chat_id, fixture.initial_messages),
          { wrapper: wrap(fake.client) },
        );
        for (const event of fixture.live_events) {
          act(() => {
            fake.emit(fixture.chat_id, event.event === "stream_end" && !snapshots
              ? { ...event, text: undefined }
              : event);
          });
          await flushStreamFrame();
        }
        const units = normalizeActivityTimeline(result.current.messages);
        expect(units.map((unit) => unit.type === "activity"
          ? unit.messages.map((message) => message.reasoning).join("")
          : unit.message.content), `snapshots=${snapshots}`).toEqual([
          "Write long code.",
          "Plan.\n\nContinue code.\n\nFinish code.",
          "```python\nfirst\nsecond",
          "Recover.\n\nContinue recovery.",
          "Recovered answer.",
        ]);
      });
    }
  });
});

it("projects active model usage without ending the turn and ignores late usage after stop", () => {
  const fake = fakeClient();
  const { result } = renderHook(() => useNanobotStream("chat-model", EMPTY_MESSAGES), {
    wrapper: wrap(fake.client),
  });
  const envelope = { chat_id: "chat-model", turn_id: "turn-model" };
  act(() => {
    fake.emit("chat-model", { ...envelope, event: "goal_status", status: "running", started_at: 1700 });
    fake.emit("chat-model", { ...envelope, event: "user_message", text: "hello", starts_turn: true, turn_seq: 0 });
    fake.emit("chat-model", { ...envelope, event: "model_request", request_id: "first", run_id: "run",
      sequence: 1, turn_seq: 1, phase: "completed", usage: { prompt_tokens: 105000, completion_tokens: 100,
        context_tokens: 105000, request_count: 1 }, round_usages: [{ prompt_tokens: 105000, completion_tokens: 100 }] });
    fake.emit("chat-model", { ...envelope, event: "model_request", request_id: "second", run_id: "run",
      sequence: 2, turn_seq: 2, phase: "started" });
  });
  expect(result.current.isStreaming).toBe(true);
  expect(composerUsageSnapshots(result.current.messages, result.current.modelRequests).at(-1)?.usage?.context_tokens).toBe(105000);
  act(() => result.current.stop());
  expect(result.current.isStreaming).toBe(true);
  act(() => fake.emit("chat-model", { ...envelope, event: "turn_end", turn_seq: 3, outcome: "cancelled" }));
  expect(result.current.isStreaming).toBe(false);
  act(() => fake.emit("chat-model", { ...envelope, event: "model_request", request_id: "late", run_id: "run",
    sequence: 3, turn_seq: 4, phase: "completed", usage: { prompt_tokens: 999, completion_tokens: 1,
      context_tokens: 999, request_count: 2 } }));
  expect(result.current.isStreaming).toBe(false);
  expect(composerUsageSnapshots(result.current.messages, result.current.modelRequests).at(-1)?.usage?.context_tokens).toBe(105000);
});

it("reads mounted streamed replies at turn_end while guarding missing starts, disconnects, and side-channel turns", () => {
  const fake = fakeClient();
  const observed: Array<{ turnId?: string; prompt?: string; reply?: string }> = [];
  const unsubNotice = fake.client.onTaskNotice(({ event }) => {
    if (event.event === "turn_end") {
      observed.push({
        turnId: event.turn_id,
        prompt: event.turn_id ? fake.client.readTurnPrompt(event.chat_id, event.turn_id) : undefined,
        reply: event.turn_id ? fake.client.readTurnReply(event.chat_id, event.turn_id) : undefined,
      });
    }
  });
  const initialHistory: UIMessage[] = [{
    id: "history-user-1", role: "user", content: "Restored question", turnId: "turn-main", createdAt: 1,
  }];
  const { result } = renderHook(() => useNanobotStream("chat-preview", initialHistory), {
    wrapper: wrap(fake.client),
  });

  const main = { chat_id: "chat-preview", turn_id: "turn-main", stream_id: "answer-main" };
  let sideTurnId!: string;
  act(() => {
    fake.emit("chat-preview", { event: "attached", chat_id: "chat-preview" });
    fake.emit("chat-preview", { ...main, event: "delta", turn_seq: 3, text: "Mounted " });
    fake.emit("chat-preview", { ...main, event: "delta", turn_seq: 4, text: "reply." });
    fake.emit("chat-preview", { ...main, event: "stream_end", text_from_seq: 3, turn_seq: 5 });
    sideTurnId = result.current.send("/status", undefined, { sideChannel: true })!.turnId;
    fake.emit("chat-preview", { event: "message", chat_id: "chat-preview", turn_id: sideTurnId, side_channel: true, text: "Side reply" });
    fake.emit("chat-preview", { event: "turn_end", chat_id: "chat-preview", turn_id: sideTurnId, outcome: "completed" });
    fake.emit("chat-preview", { event: "turn_end", chat_id: "chat-preview", turn_id: "turn-main", outcome: "completed" });
  });
  expect(observed).toEqual([
    { turnId: "turn-main", prompt: "Restored question", reply: "Mounted reply." },
  ]);
  expect(fake.client.readTurnReply("chat-preview", "turn-main")).toBeUndefined();

  let standaloneSideTurnId!: string;
  act(() => {
    standaloneSideTurnId = result.current.send("/status", undefined, { sideChannel: true })!.turnId;
    fake.emit("chat-preview", { event: "message", chat_id: "chat-preview", turn_id: standaloneSideTurnId, side_channel: true, text: "Side reply" });
  });
  expect(fake.client.readTurnReply("chat-preview", standaloneSideTurnId)).toBeUndefined();
  act(() => {
    fake.emit("chat-preview", { event: "turn_end", chat_id: "chat-preview", turn_id: standaloneSideTurnId, outcome: "completed" });
  });

  const partial = { chat_id: "chat-preview", turn_id: "turn-partial", stream_id: "answer-partial" };
  act(() => {
    fake.emit("chat-preview", { ...partial, event: "delta", turn_seq: 4, text: "tail only" });
    fake.emit("chat-preview", { ...partial, event: "stream_end", text_from_seq: 2, turn_seq: 5 });
    fake.emit("chat-preview", { event: "turn_end", chat_id: "chat-preview", turn_id: "turn-partial", outcome: "completed" });
  });
  expect(observed.at(-1)).toEqual({ turnId: "turn-partial", prompt: undefined, reply: undefined });

  const disconnected = { chat_id: "chat-preview", turn_id: "turn-dc", stream_id: "answer-dc" };
  act(() => {
    fake.emit("chat-preview", { ...disconnected, event: "delta", turn_seq: 1, text: "Do " });
    fake.emitStatus("reconnecting");
    fake.emitStatus("open");
    fake.emit("chat-preview", { ...disconnected, event: "delta", turn_seq: 3, text: "delete." });
    fake.emit("chat-preview", { ...disconnected, event: "stream_end", text_from_seq: 1, turn_seq: 4 });
    fake.emit("chat-preview", { event: "turn_end", chat_id: "chat-preview", turn_id: "turn-dc", outcome: "completed" });
  });
  expect(observed.at(-1)).toEqual({ turnId: "turn-dc", prompt: undefined, reply: undefined });

  const recovered = { chat_id: "chat-preview", turn_id: "turn-dc-text", stream_id: "answer-dc-text" };
  act(() => {
    fake.emit("chat-preview", { ...recovered, event: "delta", turn_seq: 1, text: "Do " });
    fake.emitStatus("reconnecting");
    fake.emitStatus("open");
    fake.emit("chat-preview", { ...recovered, event: "stream_end", text: "Do not delete.", text_from_seq: 1, turn_seq: 4 });
    fake.emit("chat-preview", { event: "turn_end", chat_id: "chat-preview", turn_id: "turn-dc-text", outcome: "completed" });
  });
  expect(observed.at(-1)).toEqual({ turnId: "turn-dc-text", prompt: undefined, reply: "Do not delete." });

  unsubNotice();
});
