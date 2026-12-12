import { act, cleanup, renderHook } from "@testing-library/react";
import { useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useReconnectRuns } from "@/hooks/useReconnectRuns";
import { useNanobotStream } from "@/hooks/useNanobotStream";
import { NanobotClient } from "@/lib/nanobot-client";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import type { WebuiThreadPersistedPayload } from "@/lib/types";
import { webuiThreadCache } from "@/lib/webui-thread-cache";
import { ClientProvider } from "@/providers/ClientProvider";

class TestSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  close() { this.readyState = 3; this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

function useHistoryOnly(key: string | null) {
  const { messages, messagesKey, messagesReady, history, refreshHistory, loadOlder } = useNanobotStream(
    null, undefined, false, undefined, undefined, undefined, { key },
  );
  return { messages, messagesKey, messagesReady, ...history, refresh: refreshHistory, loadOlder };
}

function completedThread(chatId = "inactive", turnId = "turn-old"): WebuiThreadPersistedPayload {
  return {
    schemaVersion: 1,
    projection: "events",
    has_pending_tool_calls: false,
    events: [
      { event: "user_message", chat_id: chatId, turn_id: turnId, text: "Take your time", starts_turn: true },
      { event: "message", chat_id: chatId, turn_id: turnId, text: "The complete answer" },
      { event: "turn_end", chat_id: chatId, turn_id: turnId },
    ],
  };
}

function response(body: WebuiThreadPersistedPayload): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

function setup() {
  const sockets: TestSocket[] = [];
  const client = new NanobotClient({
    url: "ws://test", reconnect: true, maxBackoffMs: 10,
    socketFactory: () => {
      const socket = new TestSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  client.connect();
  sockets[0].open();
  const hook = renderHook(() => useReconnectRuns(client, () => "renewed-token"));
  const running = (chatId = "inactive", turnId = "turn-old", startedAt = 123) => sockets.at(-1)!.receive({
    event: "goal_status", chat_id: chatId, turn_id: turnId,
    status: "running", started_at: startedAt,
  });
  const reopen = async () => {
    act(() => sockets.at(-1)!.close());
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    await act(async () => { sockets.at(-1)!.open(); });
  };
  const close = () => { hook.unmount(); client.close(); };
  return { client, sockets, running, reopen, close, hook };
}

function resetScenario() {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  webuiThreadCache.clear();
}

beforeEach(() => {
  vi.useFakeTimers();
  webuiThreadCache.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  webuiThreadCache.clear();
});

describe("durable run recovery", () => {
  it("settles missed old completions while a newer turn or anonymous recovery remains active", async () => {
    let finishRead!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn((url: string) => String(url).includes("/webui-thread")
      ? new Promise<Response>((resolve) => { finishRead = resolve; })
      : Promise.resolve(new Response("{}", { status: 404 }))));
    const { client, sockets, running, reopen, close } = setup();
    running();
    await reopen();
    act(() => running("inactive", "turn-new", 456));
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ClientProvider client={client} token="renewed-token">{children}</ClientProvider>
    );
    const mounted = renderHook(() => useNanobotStream("inactive", [], false,
      undefined, undefined, [], { key: "websocket:inactive" }), { wrapper });
    const mountedBody: WebuiThreadPersistedPayload = {
      ...completedThread(), schemaVersion: 3,
      completed_turn_ids: ["turn-old"], has_pending_tool_calls: true, active_turn_id: "turn-new",
    };
    mountedBody.events.push({ event: "user_message", chat_id: "inactive", turn_id: "turn-new", text: "Next task", starts_turn: true });
    await act(async () => { finishRead(response(mountedBody)); });
    expect(mounted.result.current.messages.map((message) => message.content)).toContain("The complete answer");
    expect(client.isRunCompleted("inactive", "turn-old")).toBe(true);
    expect(client.getRunState("inactive")).toMatchObject({ active: true, latestTurnId: "turn-new", startedAt: 456 });
    act(() => sockets.at(-1)!.receive({ event: "turn_end", chat_id: "inactive", turn_id: "turn-new" }));
    expect(client.isRunCompleted("inactive", "turn-new")).toBe(true);
    expect(client.getRunState("inactive")).toMatchObject({ active: false, unsettled: false, startedAt: null });
    expect(mounted.result.current.isStreaming).toBe(false);
    act(() => {
      sockets.at(-1)!.receive({ event: "turn_end", chat_id: "inactive", turn_id: "turn-old" });
      running("inactive", "turn-old", 999);
    });
    expect(mounted.result.current.isStreaming).toBe(false);
    mounted.unmount();
    close();
    resetScenario();

    for (const timing of ["before", "during"] as const) {
      let finishUnmounted!: (value: Response) => void;
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finishUnmounted = resolve; })));
      const ctx = setup();
      const early = { event: "delta", chat_id: "inactive", turn_id: "turn-old", stream_id: "old", text: "Buffered A" };
      const late = { ...early, text: "Late A" };
      const live = { event: "delta", chat_id: "inactive", turn_id: "turn-new", stream_id: "new", text: "Live B" };
      ctx.running();
      ctx.sockets[0].receive(early);
      if (timing === "before") ctx.running("inactive", "turn-new", 456);
      await ctx.reopen();
      if (timing === "during") act(() => ctx.running("inactive", "turn-new", 456));
      const newer = ctx.client.getRunState("inactive");
      const body: WebuiThreadPersistedPayload = {
        ...completedThread(), schemaVersion: 3, completed_turn_ids: ["turn-old"],
        has_pending_tool_calls: true, active_turn_id: "turn-new",
      };
      body.events.push({ event: "user_message", chat_id: "inactive", turn_id: "turn-new", text: "Next task", starts_turn: true });
      await act(async () => { finishUnmounted(response(body)); });
      expect(ctx.client.isRunCompleted("inactive", "turn-old"), timing).toBe(true);
      expect(ctx.client.getRunState("inactive"), timing).toEqual(newer);
      expect(webuiThreadCache.get("websocket:inactive"), timing).toBeUndefined();
      act(() => {
        ctx.sockets.at(-1)!.receive(late);
        ctx.sockets.at(-1)!.receive(live);
        ctx.running("inactive", "turn-old", 999);
        ctx.sockets.at(-1)!.receive({ event: "turn_end", chat_id: "inactive", turn_id: "turn-new" });
      });
      expect(ctx.client.getRunState("inactive"), timing).toMatchObject({
        active: false, unsettled: false, latestTurnId: "turn-new", startedAt: null, generation: newer.generation,
      });
      expect(ctx.client.getUnsettledRunChatIds(), timing).toEqual([]);
      const replay = vi.fn();
      ctx.client.onTranscript("inactive", replay);
      for (const content of [early, late, live]) expect(replay, timing).toHaveBeenCalledWith(content);
      expect(replay, timing).not.toHaveBeenCalledWith(expect.objectContaining({ event: "goal_status", turn_id: "turn-old" }));
      ctx.close();
      resetScenario();
    }

    for (const page of ["full page", "fragment"] as const) {
      const body: WebuiThreadPersistedPayload = {
        ...completedThread(), schemaVersion: 3, completed_turn_ids: ["turn-old"],
        has_pending_tool_calls: true, active_turn_id: null,
        ...(page === "fragment" ? {
          page: { history_generation: "generation", record_range: { turn: 0, start: 5, end: 8 },
            before_cursor: "before-5", has_more_before: true, truncated_oversized_turn: true },
        } : {}),
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(body)));
      const ctx = setup();
      ctx.running();
      ctx.sockets[0].receive({ event: "recovery_state", chat_id: "inactive", status: "resuming", recovery_id: "new-recovery", attempts: 1 });
      const generation = ctx.client.getRunGeneration("inactive");
      await ctx.reopen();
      expect(ctx.client.isRunCompleted("inactive", "turn-old"), page).toBe(true);
      expect(ctx.client.getRunState("inactive"), page).toMatchObject({
        active: true, unsettled: false, latestTurnId: "turn-old", startedAt: null, generation,
      });
      expect(webuiThreadCache.get("websocket:inactive"), page).toEqual(body);
      act(() => ctx.sockets.at(-1)!.receive({ event: "recovery_state", chat_id: "inactive", status: "recovered", recovery_id: "new-recovery", attempts: 1 }));
      expect(ctx.client.getRunState("inactive"), page).toMatchObject({ active: false, unsettled: false });
      ctx.close();
      resetScenario();
    }
  });

  it("settles unmounted completed fragments while preserving buffered/late output, tool projection, and concurrent turns", async () => {
    const chatId = "inactive";
    const turnId = "turn-old";
    const bufferedBody: WebuiThreadPersistedPayload = {
      schemaVersion: 3, sessionKey: `websocket:${chatId}`, projection: "events",
      has_pending_tool_calls: false, active_turn_id: null, completed_turn_ids: [turnId],
      page: { history_generation: "generation", record_range: { turn: 0, start: 5, end: 8 },
        before_cursor: "before-5", has_more_before: true, truncated_oversized_turn: true },
      events: [
        { event: "message", chat_id: chatId, turn_id: turnId, turn_seq: 7, text: "Later persisted answer" },
        { event: "turn_end", chat_id: chatId, turn_id: turnId, turn_seq: 8 },
      ],
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(bufferedBody)));
    const first = setup();
    const early = { event: "delta", chat_id: chatId, turn_id: turnId, turn_seq: 2, stream_id: "wire", text: "Unpersisted earlier output" };
    const late = { event: "delta", chat_id: chatId, turn_id: turnId, turn_seq: 3, stream_id: "wire", text: "Late output" };
    const activity = { event: "message", chat_id: chatId, turn_id: turnId, turn_seq: 4, kind: "tool_hint", text: "search(query)" };
    first.running();
    first.sockets[0].receive(early);
    first.sockets[0].receive({ event: "recovery_state", chat_id: chatId, turn_id: turnId,
      status: "resuming", recovery_id: "buffered-recovery", attempts: 0 });
    await first.reopen();
    expect(first.client.getRunState(chatId)).toMatchObject({ active: false, unsettled: false, startedAt: null });
    expect(first.client.isRunCompleted(chatId, turnId)).toBe(true);
    expect(webuiThreadCache.get(`websocket:${chatId}`)).toEqual(bufferedBody);
    act(() => {
      first.sockets.at(-1)!.receive(late);
      first.sockets.at(-1)!.receive(activity);
      first.running(chatId, turnId, 999);
      first.sockets.at(-1)!.receive({ event: "recovery_state", chat_id: chatId, turn_id: turnId,
        status: "resuming", recovery_id: "r1", attempts: 0 });
      first.client.restorePendingRun(chatId, first.client.getRunGeneration(chatId), turnId);
    });
    expect(first.client.getRunState(chatId)).toMatchObject({ active: false, unsettled: false, startedAt: null });
    const firstReplay = vi.fn();
    first.client.onTranscript(chatId, firstReplay);
    expect(firstReplay).toHaveBeenCalledWith(early);
    expect(firstReplay).toHaveBeenCalledWith(late);
    expect(firstReplay).toHaveBeenCalledWith(activity);
    expect(firstReplay).not.toHaveBeenCalledWith(expect.objectContaining({ event: "goal_status", turn_id: turnId, status: "running" }));
    expect(firstReplay).not.toHaveBeenCalledWith(expect.objectContaining({ event: "recovery_state", status: "resuming" }));
    first.close();
    resetScenario();

    const toolBody: WebuiThreadPersistedPayload = {
      schemaVersion: 3, sessionKey: `websocket:${chatId}`, projection: "events",
      has_pending_tool_calls: false, active_turn_id: null, completed_turn_ids: [turnId],
      page: { history_generation: "generation", record_range: { turn: 0, start: 5, end: 8 },
        before_cursor: "before-5", has_more_before: true, truncated_oversized_turn: true },
      events: [
        { event: "message", chat_id: chatId, turn_id: turnId, turn_seq: 7, text: "Persisted answer", projection_id: "answer" },
        { event: "turn_end", chat_id: chatId, turn_id: turnId, turn_seq: 8, projection_id: "end" },
      ],
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(toolBody)));
    const second = setup();
    second.running();
    second.sockets[0].receive({ event: "message", chat_id: chatId, turn_id: turnId, turn_seq: 2,
      kind: "tool_hint", text: "search(unpersisted)" });
    await second.reopen();
    expect(second.client.getRunState(chatId).active).toBe(false);
    const wrapper = ({ children }: { children: ReactNode }) => <ClientProvider client={second.client} token="renewed-token">{children}</ClientProvider>;
    const mounted = renderHook(() => useNanobotStream(chatId, [], false, undefined, undefined, [], { key: `websocket:${chatId}` }), { wrapper });
    await act(async () => {});
    expect(mounted.result.current.messages.map((message) => message.content)).toContain("search(unpersisted)");
    expect(mounted.result.current.messages.map((message) => message.content)).toContain("Persisted answer");
    expect(mounted.result.current.isStreaming).toBe(false);
    act(() => second.sockets.at(-1)!.receive({ event: "message", chat_id: chatId, turn_id: turnId, turn_seq: 3,
      kind: "tool_hint", text: "search(late)" }));
    expect(mounted.result.current.messages.map((message) => message.content)).toContain("search(late)");
    expect(second.client.getRunState(chatId).active).toBe(false);
    mounted.unmount();
    second.close();
    resetScenario();

    let finishRead!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finishRead = resolve; })));
    const third = setup();
    const earlyT = { event: "delta", chat_id: chatId, turn_id: "turn-old", turn_seq: 2, stream_id: "T", text: "T buffered" };
    const frameU = { event: "delta", chat_id: chatId, turn_id: "turn-new", turn_seq: 2, stream_id: "U", text: "U buffered" };
    const lateT = { event: "delta", chat_id: chatId, turn_id: "turn-old", turn_seq: 3, stream_id: "T", text: "T late" };
    third.running();
    third.sockets[0].receive(earlyT);
    await third.reopen();
    act(() => {
      third.running(chatId, "turn-new", 456);
      third.sockets.at(-1)!.receive(frameU);
    });
    const concurrentBody: WebuiThreadPersistedPayload = {
      schemaVersion: 3, sessionKey: `websocket:${chatId}`, projection: "events",
      has_pending_tool_calls: false, active_turn_id: null, completed_turn_ids: ["turn-old"],
      page: { history_generation: "generation", record_range: { turn: 0, start: 5, end: 8 },
        before_cursor: "before-5", has_more_before: true, truncated_oversized_turn: true },
      events: [{ event: "turn_end", chat_id: chatId, turn_id: "turn-old", turn_seq: 8 }],
    };
    await act(async () => { finishRead(response(concurrentBody)); });
    expect(third.client.isRunCompleted(chatId, "turn-old")).toBe(true);
    expect(third.client.getRunState(chatId)).toMatchObject({ active: true, unsettled: true, latestTurnId: "turn-new", startedAt: 456 });
    expect(webuiThreadCache.get(`websocket:${chatId}`)).toBeUndefined();
    const generationU = third.client.getRunGeneration(chatId);
    act(() => {
      third.sockets.at(-1)!.receive(lateT);
      third.running(chatId, "turn-old", 999);
      third.sockets.at(-1)!.receive({ event: "recovery_state", chat_id: chatId, turn_id: "turn-old",
        status: "resuming", recovery_id: "r1", attempts: 0 });
      third.sockets.at(-1)!.receive({ event: "user_message", chat_id: chatId, turn_id: "guidance",
        text: "A delayed input", starts_turn: false, active_turn_id: "turn-old", started_at: 123 });
    });
    expect(third.client.getRunState(chatId)).toMatchObject({ active: true, unsettled: true, latestTurnId: "turn-new", startedAt: 456, generation: generationU });
    const thirdReplay = vi.fn();
    third.client.onTranscript(chatId, thirdReplay);
    expect(thirdReplay).toHaveBeenCalledWith(earlyT);
    expect(thirdReplay).toHaveBeenCalledWith(frameU);
    expect(thirdReplay).toHaveBeenCalledWith(lateT);
    act(() => third.sockets.at(-1)!.receive({ event: "turn_end", chat_id: chatId, turn_id: "turn-new" }));
    expect(third.client.getRunState(chatId)).toMatchObject({ active: false, unsettled: false, latestTurnId: "turn-new" });
    third.close();
  });

  it("settles mounted fragments without gaps and holds overlapping signed-image fragments until user prefix loads", async () => {
    const chatId = "inactive";
    const turnId = "turn-old";
    const initial: WebuiThreadPersistedPayload = {
      schemaVersion: 3, sessionKey: `websocket:${chatId}`, projection: "events",
      has_pending_tool_calls: true, active_turn_id: turnId, completed_turn_ids: [],
      page: { history_generation: "generation", record_range: { turn: 0, start: 1, end: 3 },
        before_cursor: "before-1", has_more_before: true, truncated_oversized_turn: true },
      events: [{ event: "delta", chat_id: chatId, turn_id: turnId, turn_seq: 2, stream_id: "wire", text: "Before" }],
    };
    const latest: WebuiThreadPersistedPayload = {
      ...initial, has_pending_tool_calls: false, active_turn_id: null, completed_turn_ids: [turnId],
      page: { ...initial.page, record_range: { turn: 0, start: 1, end: 5 } },
      events: [
        ...initial.events,
        { event: "message", chat_id: chatId, turn_id: turnId, turn_seq: 4, text: "Answer" },
        { event: "turn_end", chat_id: chatId, turn_id: turnId, turn_seq: 5 },
      ],
    };
    let finishLatest!: (value: Response) => void;
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      const read = reads++;
      if (read === 0) return Promise.resolve(response(initial));
      if (read === 1) return new Promise<Response>((resolve) => { finishLatest = resolve; });
      return Promise.resolve(response(latest));
    }));
    const first = setup();
    const firstWrapper = ({ children }: { children: ReactNode }) => <ClientProvider client={first.client} token="renewed-token">{children}</ClientProvider>;
    const firstMounted = renderHook(() => {
      const stream = useNanobotStream(chatId, [], false, undefined, undefined, [], { key: `websocket:${chatId}` });
      useEffect(() => {
        let refreshOnOpen = false;
        return first.client.onStatus((status) => {
          if (status !== "open") refreshOnOpen = true;
          else if (refreshOnOpen) { refreshOnOpen = false; stream.refreshHistory(); }
        });
      }, [stream.refreshHistory]);
      return stream;
    }, { wrapper: firstWrapper });
    await act(async () => { first.running(); });
    await act(async () => {});
    await first.reopen();
    await act(async () => { finishLatest(response(latest)); });
    expect(webuiThreadCache.get(`websocket:${chatId}`)).toEqual(latest);
    expect(firstMounted.result.current.messages.map((message) => message.content)).toContain("Answer");
    expect(first.client.getRunState(chatId).active).toBe(false);
    expect(firstMounted.result.current.isStreaming).toBe(false);
    firstMounted.unmount();
    first.close();
    resetScenario();

    const rawImage = "![image](images/photo.png)";
    const signedImage = "![image](/api/media/signed.png)";
    const imageInitial: WebuiThreadPersistedPayload = {
      schemaVersion: 3, sessionKey: `websocket:${chatId}`, projection: "events",
      has_pending_tool_calls: true, active_turn_id: turnId, completed_turn_ids: [],
      page: { history_generation: "generation", record_range: { turn: 0, start: 1, end: 2 },
        before_cursor: "inside", has_more_before: true, truncated_oversized_turn: true },
      events: [{ event: "model_request", chat_id: chatId, turn_id: turnId, turn_seq: 2,
        request_id: "request", run_id: "run", sequence: 1, phase: "started", projection_id: "request" }],
    };
    const imageLatest: WebuiThreadPersistedPayload = {
      ...imageInitial, has_pending_tool_calls: false, active_turn_id: null, completed_turn_ids: [turnId],
      page: { ...imageInitial.page, record_range: { turn: 0, start: 1, end: 4 } },
      events: [...imageInitial.events,
        { event: "stream_end", chat_id: chatId, turn_id: turnId, turn_seq: 4,
          stream_id: "wire", text: signedImage, projection_id: "answer" },
        { event: "turn_end", chat_id: chatId, turn_id: turnId, turn_seq: 5, projection_id: "done" }],
    };
    const prefix: WebuiThreadPersistedPayload = {
      ...imageInitial, has_pending_tool_calls: false, active_turn_id: null,
      page: { ...imageInitial.page, record_range: { turn: 0, start: 0, end: 1 },
        before_cursor: null, has_more_before: false },
      events: [{ event: "user_message", chat_id: chatId, turn_id: turnId, turn_seq: 1,
        text: "Show the image", starts_turn: true, projection_id: "question" }],
    };
    let latestReads = 0;
    let finishPrefix!: (value: Response) => void;
    const fetchMock = vi.fn((url: string) => url.includes("before=")
      ? new Promise<Response>((resolve) => { finishPrefix = resolve; })
      : Promise.resolve(response(latestReads++ ? imageLatest : imageInitial)));
    vi.stubGlobal("fetch", fetchMock);
    const second = setup();
    const secondWrapper = ({ children }: { children: ReactNode }) => <ClientProvider client={second.client} token="token">{children}</ClientProvider>;
    const secondMounted = renderHook(() => useNanobotStream(chatId, [], false, undefined, undefined, [],
      { key: `websocket:${chatId}` }), { wrapper: secondWrapper });
    act(() => {
      second.running();
      second.sockets.at(-1)!.receive({ event: "delta", chat_id: chatId, turn_id: turnId, turn_seq: 3,
        stream_id: "wire", text: rawImage });
    });
    await act(async () => {});
    expect(secondMounted.result.current.messages.map((message) => message.content)).toEqual([rawImage]);
    await act(async () => { secondMounted.result.current.refreshHistory(); });
    await act(async () => {});
    expect(secondMounted.result.current.history.error).toBeNull();
    expect(secondMounted.result.current.history.hasMoreBefore).toBe(true);
    expect(secondMounted.result.current.messages.map((message) => message.content)).toEqual([rawImage]);
    expect(secondMounted.result.current.isStreaming).toBe(true);
    expect(second.client.getRunState(chatId)).toMatchObject({ active: true, unsettled: true });

    let older!: Promise<void>;
    act(() => { older = secondMounted.result.current.loadOlder(); });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toContain("before=inside");
    await act(async () => { finishPrefix(response(prefix)); await older; });
    expect(secondMounted.result.current.messages.map((message) => message.content)).toEqual(["Show the image", signedImage]);
    expect(secondMounted.result.current.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(secondMounted.result.current.history.hasMoreBefore).toBe(false);
    expect(secondMounted.result.current.isStreaming).toBe(false);
    expect(second.client.getRunState(chatId)).toMatchObject({ active: false, unsettled: false });
    secondMounted.unmount();
    second.close();
  });

  it("keeps live delivery until reconnect or refresh fragments join the visible history", async () => {
    for (const trigger of ["reconnect", "refresh"] as const) {
      const chatId = "inactive";
      const turnId = "turn-old";
      const chunk = (seq: number, text: string) => ({
        event: "delta" as const, chat_id: chatId, turn_id: turnId, turn_seq: seq,
        stream_id: "wire", text, projection_id: `history-${seq}`,
      });
      const page = (start: number, end: number, events: WebuiThreadPersistedPayload["events"], completed = false): WebuiThreadPersistedPayload => ({
        schemaVersion: 3, sessionKey: `websocket:${chatId}`, projection: "events", events,
        has_pending_tool_calls: !completed, active_turn_id: completed ? null : turnId,
        completed_turn_ids: completed ? [turnId] : [],
        page: { history_generation: "generation", record_range: { turn: 0, start, end },
          before_cursor: `before-${start}`, has_more_before: start > 0, truncated_oversized_turn: true },
      });
      const initial = page(1, 3, [chunk(2, "B"), chunk(3, "C")]);
      const latest = page(6, 9, [chunk(8, "H"), chunk(9, "I"),
        { event: "turn_end", chat_id: chatId, turn_id: turnId, turn_seq: 10, projection_id: "history-end" }], true);
      const middle = page(5, 6, [chunk(7, "G")]);
      const missing = page(3, 5, [chunk(5, "E"), chunk(6, "F")]);
      let finishLatest!: (value: Response) => void;
      let finishMiddle!: (value: Response) => void;
      let finishMissing!: (value: Response) => void;
      let latestReads = 0;
      vi.stubGlobal("fetch", vi.fn((url: string) => {
        if (url.includes("before=before-6")) return new Promise<Response>((resolve) => { finishMiddle = resolve; });
        if (url.includes("before=")) return new Promise<Response>((resolve) => { finishMissing = resolve; });
        const read = latestReads++;
        if (read === 0) return Promise.resolve(response(initial));
        if (read === 1) return new Promise<Response>((resolve) => { finishLatest = resolve; });
        return Promise.resolve(response(latest));
      }));
      const { client, sockets, running, reopen, close } = setup();
      const wrapper = ({ children }: { children: ReactNode }) => <ClientProvider client={client} token="renewed-token">{children}</ClientProvider>;
      const mounted = renderHook(() => {
        const stream = useNanobotStream(chatId, [], false, undefined, undefined, [], { key: `websocket:${chatId}` });
        useEffect(() => {
          let refreshOnOpen = false;
          return client.onStatus((status) => {
            if (status !== "open") refreshOnOpen = true;
            else if (refreshOnOpen) { refreshOnOpen = false; stream.refreshHistory(); }
          });
        }, [stream.refreshHistory]);
        return stream;
      }, { wrapper });
      await act(async () => { running(); });
      await act(async () => {});
      act(() => sockets[0].receive({ event: "delta", chat_id: chatId, turn_id: turnId,
        turn_seq: 4, stream_id: "wire", text: "D" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(mounted.result.current.messages.at(-1)?.content, trigger).toBe("BCD");
      const reconcile = vi.spyOn(client, "reconcileCanonicalCompletion");
      const fence = vi.spyOn(client, "fenceCanonicalCompletedTurns");

      if (trigger === "reconnect") await reopen();
      else await act(async () => { mounted.result.current.refreshHistory(); });
      await act(async () => { finishLatest(response(latest)); });
      expect(webuiThreadCache.get(`websocket:${chatId}`), trigger).toEqual(latest);
      expect(mounted.result.current.history.error, trigger).toBeNull();
      expect(mounted.result.current.history.loadingOlder, trigger).toBe(true);
      expect(finishMiddle, trigger).toBeTypeOf("function");
      expect(reconcile, trigger).not.toHaveBeenCalled();
      expect(fence, trigger).not.toHaveBeenCalled();
      expect(client.getRunState(chatId).active, trigger).toBe(true);
      expect(mounted.result.current.isStreaming, trigger).toBe(true);
      act(() => sockets.at(-1)!.receive({ event: "delta", chat_id: chatId, turn_id: turnId,
        turn_seq: 5, stream_id: "wire", text: "E" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(mounted.result.current.messages.at(-1)?.content, trigger).toBe("BCDE");
      await act(async () => { finishMiddle(response(middle)); });
      expect(mounted.result.current.history.loadingOlder, trigger).toBe(true);
      expect(mounted.result.current.messages.map((row) => row.content), trigger).toEqual(["BCDE"]);
      expect(finishMissing, trigger).toBeTypeOf("function");
      await act(async () => { finishMissing(response(missing)); });
      expect(mounted.result.current.messages.map((row) => row.content), trigger).toEqual(["BCDEFGHI"]);
      expect(mounted.result.current.history.loadingOlder, trigger).toBe(false);
      expect(client.getRunState(chatId).active, trigger).toBe(false);
      expect(mounted.result.current.isStreaming, trigger).toBe(false);
      const late = { event: "message", chat_id: chatId, turn_id: turnId, turn_seq: 11,
        kind: "tool_hint", text: "late activity" };
      const observed = vi.fn();
      const unsubscribe = client.onChat(chatId, observed);
      act(() => sockets.at(-1)!.receive(late));
      expect(observed, trigger).toHaveBeenCalledWith(late);
      expect(mounted.result.current.messages.map((message) => message.content), trigger).toContain("late activity");
      expect(client.getRunState(chatId).active, trigger).toBe(false);
      unsubscribe();
      mounted.unmount();
      close();
      resetScenario();
    }
  });

  it("bounds multi-chat recovery concurrency and aborts outstanding reads without starting queued chats on drop", async () => {
    const reads: Array<{ chatId: string; resolve: (value: Response) => void }> = [];
    let active = 0;
    let peak = 0;
    const boundedFetch = vi.fn().mockImplementation((url: string) => {
      active += 1;
      peak = Math.max(peak, active);
      const key = decodeURIComponent(url.split("/sessions/")[1].split("/")[0]);
      return new Promise<Response>((resolve) => { reads.push({ chatId: key.slice("websocket:".length), resolve }); })
        .finally(() => { active -= 1; });
    });
    vi.stubGlobal("fetch", boundedFetch);
    const first = setup();
    for (let index = 0; index < 9; index += 1) first.running(`chat-${index}`);
    await first.reopen();
    expect(boundedFetch).toHaveBeenCalledTimes(4);
    first.running("chat-8", "turn-new", 456);
    let answered = 0;
    for (let round = 0; round < 9 && answered < 9; round += 1) {
      const batch = reads.slice(answered);
      await act(async () => {
        for (const read of batch) read.resolve(response(completedThread(read.chatId)));
      });
      answered += batch.length;
    }
    expect(boundedFetch).toHaveBeenCalledTimes(9);
    expect(peak).toBe(4);
    expect(first.client.getUnsettledRunChatIds()).toEqual(["chat-8"]);
    expect(first.client.getRunState("chat-8").startedAt).toBe(456);
    expect(webuiThreadCache.get("websocket:chat-8")).toBeUndefined();
    first.close();
    resetScenario();

    const abortableReads: Array<{ signal: AbortSignal; resolve: (value: Response) => void }> = [];
    const abortFetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => (
      new Promise<Response>((resolve) => { abortableReads.push({ signal: init.signal!, resolve }); })
    ));
    vi.stubGlobal("fetch", abortFetch);
    const second = setup();
    for (let index = 0; index < 8; index += 1) second.running(`chat-${index}`);
    await second.reopen();
    expect(abortFetch).toHaveBeenCalledTimes(4);
    await act(async () => { second.sockets.at(-1)!.close(); });
    expect(abortableReads.every((read) => read.signal.aborted)).toBe(true);
    await act(async () => {
      for (const read of abortableReads) read.resolve(response(completedThread()));
    });
    expect(abortFetch).toHaveBeenCalledTimes(4);
    expect(second.client.getUnsettledRunChatIds()).toHaveLength(8);
    second.close();
  });

  it("coordinates recovery HTTP reads with mounted session history across simultaneous, terminal, and pre-outage reads", async () => {
    const cached = completedThread();
    cached.events = cached.events.slice(0, 2);
    cached.events[1] = { event: "message", chat_id: "inactive", turn_id: "turn-old", text: "Partial" };
    cached.has_pending_tool_calls = true;
    cached.active_turn_id = "turn-old";
    cached.revision = "active-page";
    webuiThreadCache.set("websocket:inactive", cached);
    let resolveRecovery!: (value: Response) => void;
    const sharedFetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockImplementation(() => new Promise<Response>((resolve) => { resolveRecovery = resolve; }));
    vi.stubGlobal("fetch", sharedFetch);
    const shared = setup();
    shared.running();
    const sharedWrapper = ({ children }: { children: ReactNode }) => (
      <ClientProvider client={shared.client} token="renewed-token">{children}</ClientProvider>
    );
    const sharedMounted = renderHook(() => {
      const history = useHistoryOnly("websocket:inactive");
      useEffect(() => {
        let refreshOnOpen = false;
        return shared.client.onStatus((status) => {
          if (status !== "open") refreshOnOpen = true;
          else if (refreshOnOpen) {
            refreshOnOpen = false;
            history.refresh();
          }
        });
      }, [history.refresh]);
      return history;
    }, { wrapper: sharedWrapper });
    await act(async () => {});
    expect(sharedFetch).toHaveBeenCalledTimes(1);
    await shared.reopen();
    expect(sharedFetch).toHaveBeenCalledTimes(2);
    expect(sharedFetch.mock.calls[1][1].headers["If-None-Match"]).toBe('"active-page"');
    await act(async () => { resolveRecovery(response(completedThread())); });
    expect(sharedMounted.result.current.messages.at(-1)?.content).toBe("The complete answer");
    expect(shared.client.getRunState("inactive").startedAt).toBeNull();
    expect(sharedFetch).toHaveBeenCalledTimes(2);
    sharedMounted.unmount();
    shared.close();
    resetScenario();

    for (const timing of ["together", "separate"] as const) {
      const idle: WebuiThreadPersistedPayload = {
        schemaVersion: 1, projection: "events", events: [],
        completed_turn_ids: [], has_pending_tool_calls: false, active_turn_id: null,
      };
      const active = completedThread();
      active.events = active.events.slice(0, 1);
      active.completed_turn_ids = [];
      active.has_pending_tool_calls = true;
      active.active_turn_id = "turn-old";
      const reads: Array<{ signal: AbortSignal; resolve: (value: Response) => void }> = [];
      const fetchMock = vi.fn().mockResolvedValueOnce(response(idle))
        .mockImplementation((_url: string, init: RequestInit) => new Promise<Response>((resolve) => {
          reads.push({ signal: init.signal!, resolve });
        }));
      vi.stubGlobal("fetch", fetchMock);
      const { client, sockets, running, reopen, close } = setup();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <ClientProvider client={client} token="renewed-token">{children}</ClientProvider>
      );
      const mounted = renderHook(() => {
        const history = useHistoryOnly("websocket:inactive");
        const stream = useNanobotStream(
          "inactive", history.messages, history.hasPendingToolCalls,
          undefined, undefined, history.completedTurnIds,
        );
        useEffect(() => client.onSessionUpdate((chatId, scope) => {
          if (chatId === "inactive" && scope !== "metadata") history.refresh();
        }), [history.refresh]);
        useEffect(() => {
          let refreshOnOpen = false;
          return client.onStatus((status) => {
            if (status !== "open") refreshOnOpen = true;
            else if (refreshOnOpen) {
              refreshOnOpen = false;
              history.refresh();
            }
          });
        }, [history.refresh]);
        return { history, stream };
      }, { wrapper });
      await act(async () => {});
      act(() => running());
      await reopen();
      expect(fetchMock, timing).toHaveBeenCalledTimes(2);
      act(() => {
        sockets.at(-1)!.receive({ event: "message", chat_id: "inactive", turn_id: "turn-old", text: "The complete answer" });
        sockets.at(-1)!.receive({ event: "turn_end", chat_id: "inactive", turn_id: "turn-old" });
        if (timing === "together") {
          sockets.at(-1)!.receive({ event: "session_updated", chat_id: "inactive", scope: "thread" });
        }
      });
      await act(async () => {});
      expect(fetchMock, timing).toHaveBeenCalledTimes(3);
      expect(reads[0].signal.aborted, timing).toBe(true);
      await act(async () => { reads[0].resolve(response(active)); });
      expect(mounted.result.current.history.hasPendingToolCalls, timing).toBe(false);
      expect(mounted.result.current.stream.isStreaming, timing).toBe(false);
      const completed = completedThread();
      completed.completed_turn_ids = ["turn-old"];
      if (timing === "separate") {
        act(() => sockets.at(-1)!.receive({ event: "session_updated", chat_id: "inactive", scope: "thread" }));
        await act(async () => {});
        expect(fetchMock, timing).toHaveBeenCalledTimes(4);
        await act(async () => {
          reads[1].resolve(response(completed));
          reads[2].resolve(new Response("unavailable", { status: 503 }));
        });
        expect(mounted.result.current.history.error, timing).toBe("HTTP 503");
        expect(mounted.result.current.history.loading, timing).toBe(false);
        expect(mounted.result.current.stream.messages.at(-1)?.content, timing).toBe("The complete answer");
      } else {
        await act(async () => { reads[1].resolve(response(completed)); });
        expect(mounted.result.current.history.messages.at(-1)?.content, timing).toBe("The complete answer");
      }
      expect(mounted.result.current.stream.isStreaming, timing).toBe(false);
      expect(client.hasUnsettledRun("inactive"), timing).toBe(false);
      mounted.unmount();
      close();
      resetScenario();
    }

    for (const timing of ["before", "during"] as const) {
      const stale = completedThread();
      stale.events = stale.events.slice(0, 1);
      stale.has_pending_tool_calls = true;
      stale.active_turn_id = "turn-old";
      const reads: Array<(response: Response) => void> = [];
      const fetchMock = vi.fn().mockImplementation(() => new Promise<Response>((resolve) => { reads.push(resolve); }));
      vi.stubGlobal("fetch", fetchMock);
      const { client, sockets, running, reopen, close } = setup();
      running();
      if (timing === "during") {
        act(() => sockets.at(-1)!.close());
        await act(async () => { await vi.advanceTimersByTimeAsync(10); });
        expect(client.status, timing).toBe("connecting");
      }
      const wrapper = ({ children }: { children: ReactNode }) => (
        <ClientProvider client={client} token="renewed-token">{children}</ClientProvider>
      );
      const mounted = renderHook(() => useHistoryOnly("websocket:inactive"), { wrapper });
      expect(fetchMock, timing).toHaveBeenCalledTimes(1);
      if (timing === "before") await reopen();
      else await act(async () => { sockets.at(-1)!.open(); });
      expect(fetchMock, timing).toHaveBeenCalledTimes(2);
      await act(async () => { reads[1](response(completedThread())); });
      await act(async () => { reads[0](response(stale)); });
      expect(mounted.result.current.messages.at(-1)?.content, timing).toBe("The complete answer");
      expect(mounted.result.current.hasPendingToolCalls, timing).toBe(false);
      expect(client.getRunState("inactive").startedAt, timing).toBeNull();
      mounted.unmount();
      close();
      resetScenario();
    }
  });

  it("settles completed chats across inactive, mixed running, and older metadata-less hosts", async () => {
    // The oldest protocol-1 host need not supply active_turn_id or completed_turn_ids.
    const body = completedThread();
    const firstFetch = vi.fn().mockResolvedValue(response(body));
    vi.stubGlobal("fetch", firstFetch);
    const first = setup();
    first.running();
    first.sockets[0].receive({ event: "delta", chat_id: "inactive", turn_id: "turn-old", text: "The" });
    const cachedAtCompletion: WebuiThreadPersistedPayload[] = [];
    first.client.onRunStatus((chatId, state) => {
      if (!state.active) cachedAtCompletion.push(webuiThreadCache.get(`websocket:${chatId}`)!);
    });
    await first.reopen();
    expect(firstFetch).toHaveBeenCalledWith(
      "/api/sessions/websocket%3Ainactive/webui-thread?limit=40&direction=latest&include_model_requests=1&context_graph_encoding=references-v1",
      expect.objectContaining({ headers: { Authorization: "Bearer renewed-token" } }),
    );
    expect(first.client.getRunState("inactive").startedAt).toBeNull();
    expect(first.client.hasUnsettledRun("inactive")).toBe(false);
    expect(cachedAtCompletion).toEqual([body]);
    expect(projectThreadEvents(cachedAtCompletion[0].events).at(-1)?.content).toBe("The complete answer");
    const delayed = vi.fn();
    first.client.onTranscript("inactive", delayed);
    expect(delayed).not.toHaveBeenCalled();
    first.close();
    resetScenario();

    const runningBody = completedThread("running", "turn-running");
    runningBody.events = runningBody.events.slice(0, 1);
    runningBody.has_pending_tool_calls = true;
    runningBody.active_turn_id = "turn-running";
    const secondFetch = vi.fn().mockImplementation((url: string) => Promise.resolve(response(
      url.includes("websocket%3Arunning") ? runningBody : completedThread(),
    )));
    vi.stubGlobal("fetch", secondFetch);
    const second = setup();
    second.running();
    second.running("running", "turn-running", 456);
    const runStatus = vi.fn();
    second.client.onRunStatus(runStatus);
    await second.reopen();
    expect(secondFetch).toHaveBeenCalledTimes(2);
    expect(second.client.getRunState("inactive").startedAt).toBeNull();
    expect(second.client.getRunState("running").startedAt).toBe(456);
    expect(second.client.getRunTurnId("running")).toBe("turn-running");
    expect(second.client.hasUnsettledRun("running")).toBe(true);
    expect(runStatus).toHaveBeenCalledTimes(3);
    second.close();
    resetScenario();

    const olderHostBody = completedThread();
    Reflect.deleteProperty(olderHostBody, "has_pending_tool_calls");
    olderHostBody.completed_turn_ids = ["turn-old"];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(olderHostBody)));
    const third = setup();
    third.running();
    await third.reopen();
    expect(third.client.getRunState("inactive").startedAt).toBeNull();
    expect(third.client.hasUnsettledRun("inactive")).toBe(false);
    expect(webuiThreadCache.get("websocket:inactive")).toEqual(olderHostBody);
    third.close();
  });

  it("keeps runs unresolved on failed reads, missing metadata, stale snapshots, ACK-lost sends, and non-terminal pages", async () => {
    for (const failure of ["failed read", "missing activity state"] as const) {
      const body = completedThread();
      Reflect.deleteProperty(body, "has_pending_tool_calls");
      body.events = body.events.slice(0, 2);
      const fetchMock = failure === "failed read"
        ? vi.fn().mockRejectedValue(new Error("offline"))
        : vi.fn().mockResolvedValue(response(body));
      vi.stubGlobal("fetch", fetchMock);
      const { client, running, reopen, close } = setup();
      running();
      await reopen();
      expect(client.getRunState("inactive").startedAt, failure).toBe(123);
      expect(client.hasUnsettledRun("inactive"), failure).toBe(true);
      expect(webuiThreadCache.get("websocket:inactive"), failure).toBeUndefined();
      close();
      resetScenario();
    }

    let resolveStale!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => new Promise<Response>((resolve) => {
      resolveStale = resolve;
    })));
    const staleCtx = setup();
    staleCtx.running();
    await staleCtx.reopen();
    staleCtx.running("inactive", "turn-new", 456);
    await act(async () => { resolveStale(response(completedThread())); });
    expect(staleCtx.client.getRunState("inactive").startedAt).toBe(456);
    expect(staleCtx.client.getRunTurnId("inactive")).toBe("turn-new");
    expect(staleCtx.client.hasUnsettledRun("inactive")).toBe(true);
    expect(webuiThreadCache.get("websocket:inactive")).toBeUndefined();
    staleCtx.close();
    resetScenario();

    const previousBody = completedThread("inactive", "previous-turn");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(previousBody)));
    const ackLostCtx = setup();
    ackLostCtx.client.sendMessage("inactive", "A newly submitted task", undefined, { turnId: "unacknowledged-turn" });
    await ackLostCtx.reopen();
    expect(ackLostCtx.client.getRunTurnId("inactive")).toBe("unacknowledged-turn");
    expect(ackLostCtx.client.hasUnsettledRun("inactive")).toBe(true);
    ackLostCtx.close();
    resetScenario();

    const incompleteBody = completedThread();
    incompleteBody.completed_turn_ids = [];
    incompleteBody.has_pending_tool_calls = true;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(incompleteBody)));
    const incompleteCtx = setup();
    incompleteCtx.running();
    await incompleteCtx.reopen();
    expect(incompleteCtx.client.getRunState("inactive").startedAt).toBe(123);
    expect(incompleteCtx.client.hasUnsettledRun("inactive")).toBe(true);
    expect(webuiThreadCache.get("websocket:inactive")).toBeUndefined();
    incompleteCtx.close();
    resetScenario();

    let resolveRacing!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => new Promise<Response>((resolve) => {
      resolveRacing = resolve;
    })));
    const queuedCtx = setup();
    act(() => queuedCtx.sockets[0].close());
    queuedCtx.client.sendMessage("inactive", "A queued task", undefined, { turnId: "turn-queued" });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    await act(async () => { queuedCtx.sockets.at(-1)!.open(); });
    act(() => queuedCtx.running("inactive", "turn-queued", 456));
    const racingBody = completedThread("inactive", "turn-queued");
    racingBody.events = racingBody.events.slice(0, 1);
    racingBody.completed_turn_ids = [];
    racingBody.active_turn_id = null;
    await act(async () => { resolveRacing(response(racingBody)); });
    expect(queuedCtx.client.getRunState("inactive").startedAt).toBe(456);
    expect(queuedCtx.client.hasUnsettledRun("inactive")).toBe(true);
    expect(webuiThreadCache.get("websocket:inactive")).toBeUndefined();
    const resumed = vi.fn();
    queuedCtx.client.onTranscript("inactive", resumed);
    resumed.mockClear();
    act(() => {
      queuedCtx.running("inactive", "turn-queued", 456);
      queuedCtx.sockets.at(-1)!.receive({ event: "delta", chat_id: "inactive", turn_id: "turn-queued", text: "Resumed answer" });
    });
    expect(resumed).toHaveBeenCalledWith(expect.objectContaining({ event: "goal_status", status: "running" }));
    expect(resumed).toHaveBeenCalledWith(expect.objectContaining({ event: "delta", text: "Resumed answer" }));
    queuedCtx.close();
  });

  it("ignores stale recovery responses after another transport drop or coordinator disposal", async () => {
    let resolveDropped!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => new Promise<Response>((resolve) => {
      resolveDropped = resolve;
    })));
    const droppedCtx = setup();
    droppedCtx.running();
    await droppedCtx.reopen();
    act(() => droppedCtx.sockets.at(-1)!.close());
    await act(async () => { resolveDropped(response(completedThread())); });
    expect(droppedCtx.client.getRunState("inactive").startedAt).toBe(123);
    expect(droppedCtx.client.hasUnsettledRun("inactive")).toBe(true);
    expect(webuiThreadCache.get("websocket:inactive")).toBeUndefined();
    droppedCtx.close();
    resetScenario();

    let resolveDisposed!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => new Promise<Response>((resolve) => {
      resolveDisposed = resolve;
    })));
    const disposedCtx = setup();
    disposedCtx.running();
    await disposedCtx.reopen();
    disposedCtx.hook.unmount();
    await act(async () => { resolveDisposed(response(completedThread())); });
    expect(disposedCtx.client.getRunState("inactive").startedAt).toBe(123);
    expect(webuiThreadCache.get("websocket:inactive")).toBeUndefined();
    disposedCtx.close();
  });
});
