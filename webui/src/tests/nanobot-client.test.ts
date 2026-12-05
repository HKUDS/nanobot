import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { currentLocale, setAppLanguage } from "@/i18n";
import { NanobotClient } from "@/lib/nanobot-client";
import type { SidebarStatePayload } from "@/lib/types";

class FakeSocket {
  static instances: FakeSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  url: string;
  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev?: { code?: number }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }

  fakeCloseWithCode(code: number) {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code });
  }

  fakeOpen() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }

  fakeMessage(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

function lastSocket(): FakeSocket {
  const s = FakeSocket.instances.at(-1);
  if (!s) throw new Error("no socket created yet");
  return s;
}

function lastRequestId(socket: FakeSocket = lastSocket()): string {
  const frame = JSON.parse(socket.sent.at(-1) ?? "{}");
  if (typeof frame.request_id !== "string") throw new Error("Expected a request ID on the last sent frame");
  return frame.request_id;
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});

afterEach(() => {
  Reflect.deleteProperty(window, "nanobotHost");
  vi.useRealTimers();
});

describe("NanobotClient", () => {
  it.each([
    { reasoning_effort: "high", codex_fast_mode: true },
    { reasoning_effort: null, codex_fast_mode: false },
    { reasoning_effort: null, codex_fast_mode: null },
  ])("transmits the whole model option selection without dropping false or null: %j", (modelOptions) => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    client.sendMessage("chat", "normal message", undefined, { modelOptions });
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ type: "message", model_options: modelOptions });
    client.sendMessage("chat", "keep saved options");
    expect(JSON.parse(socket.sent.at(-1)!)).not.toHaveProperty("model_options");
    client.close();
  });

  it("sends the current language with each slash command on the same connection", async () => {
    const original = currentLocale();
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    try {
      for (const locale of ["fr", "zh-CN"] as const) {
        await setAppLanguage(locale);
        client.sendMessage("chat", "/help");
        expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ content: "/help", locale });
      }
    } finally {
      client.close();
      await setAppLanguage(original);
    }
  });

  it("omits model options for Temporary Chats and shell commands", async () => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    const created = client.newTemporaryChat();
    socket.fakeMessage({ event: "attached", chat_id: "temporary-options", temporary: true, request_id: lastRequestId(socket) });
    await created;
    const modelOptions = { reasoning_effort: "high", codex_fast_mode: true };
    client.sendMessage("temporary-options", "temporary message", undefined, { modelOptions });
    expect(JSON.parse(socket.sent.at(-1)!)).not.toHaveProperty("model_options");
    client.sendMessage("regular", "pwd", undefined, { modelOptions, userShell: true });
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ user_shell: true });
    expect(JSON.parse(socket.sent.at(-1)!)).not.toHaveProperty("model_options");
    client.close();
  });

  it("uses a stable host/path preference scope across token refresh, including custom host transports", () => {
    const client = new NanobotClient({ url: "ws://host/ws?token=secret", reconnect: false });
    expect(client.preferenceScope).toBe("ws://host/ws");
    client.updateUrl("ws://host/ws?token=refreshed");
    expect(client.preferenceScope).toBe("ws://host/ws");
    client.updateUrl("nanobot-host://other-host/events?token=secret");
    expect(client.preferenceScope).toBe("nanobot-host://other-host/events");
  });

  const chatRequests = [
    { type: "new_chat", start: (client: NanobotClient, timeout: number) => client.newChat(timeout) },
    { type: "new_temporary_chat", start: (client: NanobotClient, timeout: number) => client.newTemporaryChat(timeout) },
    { type: "fork_chat", start: (client: NanobotClient, timeout: number) => client.forkChat("source", 1, undefined, timeout) },
  ];

  it("does not send an expired queued creation after reconnect", async () => {
    const client = new NanobotClient({ url: "ws://test", socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().close();
    const expired = expect(client.newChat(100)).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(100);
    await expired;
    await vi.advanceTimersByTimeAsync(400);
    const socket = lastSocket();
    socket.fakeOpen();
    expect(socket.sent.map((frame) => JSON.parse(frame).type)).not.toContain("new_chat");
    client.close();
  });

  it("does not confuse a reconnect attachment with fork creation", async () => {
    const client = new NanobotClient({ url: "ws://test", socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    lastSocket().fakeOpen();
    client.attach("existing");
    lastSocket().close();
    const resolved = vi.fn();
    const creation = client.forkChat("source", 1).then(resolved);
    await vi.advanceTimersByTimeAsync(500);
    const socket = lastSocket();
    socket.fakeOpen();
    socket.fakeMessage({ event: "attached", chat_id: "existing" });
    await Promise.resolve();
    expect(resolved).not.toHaveBeenCalled();
    socket.fakeMessage({ event: "attached", chat_id: "fresh", request_id: lastRequestId(socket) });
    await creation;
    expect(resolved).toHaveBeenCalledWith("fresh");
    client.close();
  });

  it.each(chatRequests)("matches $type replies by ID and ignores late successes and errors", async ({ type, start }) => {
    const client = new NanobotClient({ url: "ws://test", socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    socket.fakeMessage({ event: "ready", chat_id: "default", client_id: "webui" });
    const expired = expect(start(client, 100)).rejects.toThrow("outcome is unknown");
    const oldFrame = JSON.parse(socket.sent.at(-1)!);
    await vi.advanceTimersByTimeAsync(100);
    await expired;
    const resolved = vi.fn();
    const rejected = vi.fn();
    const creation = start(client, 1_000).then(resolved, rejected);
    const frame = JSON.parse(socket.sent.at(-1)!);
    expect(frame.request_id).not.toBe(oldFrame.request_id);
    const temporary = type === "new_temporary_chat";
    socket.fakeMessage({ event: "attached", chat_id: "old", temporary, request_id: oldFrame.request_id });
    socket.fakeMessage({ event: "error", detail: "workspace_scope_rejected", request_id: oldFrame.request_id });
    // Ordinary attachment responses do not complete a creation request.
    socket.fakeMessage({ event: "attached", chat_id: "unrelated", temporary });
    socket.fakeMessage({ event: "error", detail: "fork_chat_failed" });
    socket.fakeMessage({ event: "error", detail: "workspace_scope_rejected", chat_id: "another", turn_id: "turn" });
    socket.fakeMessage({ event: "error", detail: "invalid_sidebar_state" });
    await Promise.resolve();
    expect(resolved).not.toHaveBeenCalled();
    expect(rejected).not.toHaveBeenCalled();
    if (temporary) {
      expect(socket.sent.map((value) => JSON.parse(value))).toContainEqual({ type: "discard_temporary_chat", chat_id: "old" });
    }
    socket.fakeMessage({ event: "attached", chat_id: "fresh", temporary, request_id: frame.request_id });
    await creation;
    expect(resolved).toHaveBeenCalledWith("fresh");
    client.close();
  });

  it("does not replay a sent chat request after reconnect and correlates the next request", async () => {
    const client = new NanobotClient({ url: "ws://test", onReauth: async () => "ws://refreshed",
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({ event: "ready", chat_id: "default", client_id: "webui" });
    const interrupted = expect(client.newChat()).rejects.toThrow("socket closed");
    const interruptedRequestId = lastRequestId();
    lastSocket().close();
    await interrupted;
    await vi.advanceTimersByTimeAsync(500);
    const socket = lastSocket();
    expect(socket.url).toBe("ws://refreshed");
    socket.fakeOpen();
    socket.fakeMessage({ event: "ready", chat_id: "default", client_id: "webui" });
    expect(socket.sent.filter((value) => JSON.parse(value).type === "new_chat")).toHaveLength(0);
    const creation = client.newChat();
    expect(lastRequestId(socket)).not.toBe(interruptedRequestId);
    socket.fakeMessage({ event: "attached", chat_id: "fresh", request_id: lastRequestId(socket) });
    await expect(creation).resolves.toBe("fresh");
    expect(socket.sent.filter((value) => JSON.parse(value).type === "new_chat")).toHaveLength(1);
    client.close();
  });

  it("does not reconnect when closed while reauthentication is pending", async () => {
    let finishAuth!: (url: string) => void;
    const onReauth = vi.fn(() => new Promise<string>((resolve) => { finishAuth = resolve; }));
    const client = new NanobotClient({ url: "ws://test", onReauth,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().close();
    await vi.advanceTimersByTimeAsync(500);
    expect(onReauth).toHaveBeenCalledOnce();
    client.close();
    client.updateUrl("ws://replacement");
    finishAuth("ws://stale-auth");
    await Promise.resolve();
    expect(client.status).toBe("closed");
    expect(FakeSocket.instances).toHaveLength(1);
    client.connect();
    expect(lastSocket().url).toBe("ws://replacement");
    client.close();
  });

  it("settles queued creation on close and ignores callbacks from the replaced socket", async () => {
    const client = new NanobotClient({ url: "ws://test", socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const previous = lastSocket();
    // Browser close() returns before its queued close event is delivered.
    previous.close = () => { previous.readyState = FakeSocket.CLOSING; };
    const closed = expect(client.newChat()).rejects.toThrow("socket closed");
    client.close();
    await closed;
    client.connect();
    const current = lastSocket();
    current.fakeOpen();
    expect(current.sent.map((value) => JSON.parse(value).type)).not.toContain("new_chat");
    const resolved = vi.fn();
    const creation = client.newChat().then(resolved);
    previous.fakeOpen();
    previous.fakeMessage({ event: "attached", chat_id: "stale" });
    previous.onerror?.();
    previous.onclose?.();
    await Promise.resolve();
    expect(client.status).toBe("open");
    expect(resolved).not.toHaveBeenCalled();
    current.fakeMessage({ event: "attached", chat_id: "fresh", request_id: lastRequestId(current) });
    await creation;
    expect(resolved).toHaveBeenCalledWith("fresh");
    client.close();
  });

  it("notifies ready consumers after server ready frames, including reconnects", async () => {
    const client = new NanobotClient({ url: "ws://test?token=fixture-token", socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    const ready = vi.fn();
    const unsubscribe = client.onReady(ready);
    client.connect();
    lastSocket().fakeOpen();
    expect(ready).not.toHaveBeenCalled();
    lastSocket().fakeMessage({ event: "ready", chat_id: "first" });
    expect(ready).toHaveBeenCalledTimes(1);
    expect(client.defaultChatId).toBe("first");
    lastSocket().close();
    await vi.advanceTimersByTimeAsync(1_000);
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({ event: "ready", chat_id: "second" });
    expect(ready).toHaveBeenCalledTimes(2);
    expect(client.defaultChatId).toBe("second");
    unsubscribe();
    lastSocket().fakeMessage({ event: "ready", chat_id: "third" });
    expect(client.defaultChatId).toBe("third");
    expect(ready).toHaveBeenCalledTimes(2);
    client.close();
  });

  it("delivers payload-free pairing changes, isolates listeners and unsubscribes", () => {
    const client = new NanobotClient({ url: "ws://test", socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    const pairing = vi.fn();
    client.onPairingChange(() => { throw new Error("view failed"); });
    const unsubscribe = client.onPairingChange(pairing);
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({ event: "pairing_changed" });
    expect(pairing).toHaveBeenCalledTimes(1);
    expect(pairing).toHaveBeenCalledWith();
    unsubscribe();
    lastSocket().fakeMessage({ event: "pairing_changed" });
    expect(pairing).toHaveBeenCalledTimes(1);
    client.close();
  });

  it("emits live task notices without mounted chats, not when the chat replays", () => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    lastSocket().fakeOpen();
    const broken = client.onTaskNotice(() => { throw new Error("optional notification failed"); });
    const notice = vi.fn();
    const unsubscribe = client.onTaskNotice(notice);
    client.attach("away");
    const event = { event: "turn_end", chat_id: "away", turn_id: "turn", outcome: "completed" };
    const stream = { chat_id: "away", turn_id: "turn", stream_id: "answer" };
    lastSocket().fakeMessage({ ...stream, event: "delta", turn_seq: 3, text: "All " });
    lastSocket().fakeMessage({ ...stream, event: "reasoning_delta", turn_seq: 4, text: "private" });
    lastSocket().fakeMessage({ ...stream, event: "delta", turn_seq: 5, text: "done." });
    lastSocket().fakeMessage({ ...stream, event: "stream_end", text_from_seq: 3, turn_seq: 6 });
    expect(client.readTurnReply("away", "turn")).toBe("All done.");
    expect(client.readTurnReply("away", "other")).toBeUndefined();
    expect(client.readTurnReply("elsewhere", "turn")).toBeUndefined();
    lastSocket().fakeMessage(event);
    expect(notice).toHaveBeenCalledWith({ event, temporary: false });
    const replay = vi.fn();
    client.onTranscript("away", replay);
    expect(replay).toHaveBeenCalledWith(event);
    expect(notice).toHaveBeenCalledOnce();
    broken(); unsubscribe(); client.close();
  });
  it("falls back when the unmounted chat missed the first chunk or only received intermediate text", () => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    client.attach("away");
    const turn = { chat_id: "away", turn_id: "turn", stream_id: "answer" };
    socket.fakeMessage({ ...turn, event: "delta", turn_seq: 4, text: "tail only" });
    socket.fakeMessage({ ...turn, event: "stream_end", text_from_seq: 2 });
    expect(client.readTurnReply("away", "turn")).toBeUndefined();
    socket.fakeMessage({ ...turn, event: "stream_end", text: "tool preamble", resuming: true });
    expect(client.readTurnReply("away", "turn")).toBeUndefined();
    socket.fakeMessage({ ...turn, event: "message", kind: "progress", text: "private tool output" });
    expect(client.readTurnReply("away", "turn")).toBeUndefined();
    socket.fakeMessage({ ...turn, event: "message", text: "Final response" });
    expect(client.readTurnReply("away", "turn")).toBe("Final response");
    client.close();
  });
  it("falls back when an unmounted stream spans a transport disconnect without a final snapshot", () => {
    const client = new NanobotClient({ url: "ws://test", reconnect: true,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    lastSocket().fakeOpen();
    client.attach("away");
    const first = { chat_id: "away", turn_id: "turn-1", stream_id: "answer-1" };
    lastSocket().fakeMessage({ ...first, event: "delta", turn_seq: 3, text: "Do " });
    // A re-attach on a healthy socket does not break the stream.
    lastSocket().fakeMessage({ event: "attached", chat_id: "away" });
    lastSocket().fakeMessage({ ...first, event: "delta", turn_seq: 4, text: "keep." });
    lastSocket().fakeMessage({ ...first, event: "stream_end", text_from_seq: 3, turn_seq: 5 });
    expect(client.readTurnReply("away", "turn-1")).toBe("Do keep.");
    lastSocket().fakeMessage({ event: "turn_end", chat_id: "away", turn_id: "turn-1", outcome: "completed" });

    const broken = { chat_id: "away", turn_id: "turn-2", stream_id: "answer-2" };
    lastSocket().fakeMessage({ ...broken, event: "delta", turn_seq: 3, text: "Do " });
    lastSocket().close();
    vi.advanceTimersByTime(600);
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({ event: "attached", chat_id: "away" });
    // Middle chunk (turn_seq 4: "not ") was lost during disconnect.
    lastSocket().fakeMessage({ ...broken, event: "delta", turn_seq: 5, text: "delete." });
    lastSocket().fakeMessage({ ...broken, event: "stream_end", text_from_seq: 3, turn_seq: 6 });
    expect(client.readTurnReply("away", "turn-2")).toBeUndefined();
    // Mounting the chat before turn_end still receives the disconnected-stream marker.
    const readMounted = vi.fn((_turnId: string, disconnected?: ReadonlySet<string>) =>
      disconnected?.has("turn-2\0answer-2") ? undefined : "spliced");
    const unsub = client.onTranscript("away", () => {}, readMounted);
    expect(client.readTurnReply("away", "turn-2")).toBeUndefined();
    expect(readMounted).toHaveBeenCalledOnce();
    unsub();
    // An authoritative snapshot on stream_end is still trusted.
    lastSocket().fakeMessage({ ...broken, event: "stream_end", text: "Do not delete.", text_from_seq: 3, turn_seq: 7 });
    expect(client.readTurnReply("away", "turn-2")).toBe("Do not delete.");
    lastSocket().fakeMessage({ event: "turn_end", chat_id: "away", turn_id: "turn-2", outcome: "completed" });

    // A new stream started after reconnect previews normally.
    const fresh = { chat_id: "away", turn_id: "turn-3", stream_id: "answer-3" };
    lastSocket().fakeMessage({ ...fresh, event: "delta", turn_seq: 1, text: "Fresh." });
    lastSocket().fakeMessage({ ...fresh, event: "stream_end", text_from_seq: 1, turn_seq: 2 });
    expect(client.readTurnReply("away", "turn-3")).toBe("Fresh.");
    client.close();
  });
  it("tracks the latest user prompt per active turn across unmounted chats and clears it on turn_end", () => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    client.attach("away");
    const observed: Array<string | undefined> = [];
    client.onTaskNotice(({ event }) => {
      if (event.event === "turn_end" && event.turn_id) {
        observed.push(client.readTurnPrompt(event.chat_id, event.turn_id));
      }
    });
    client.sendMessage("away", "What is the weather in Nanjing?", undefined, { turnId: "turn-1" });
    expect(client.readTurnPrompt("away", "turn-1")).toBe("What is the weather in Nanjing?");
    // Cross-session messages do not overwrite the user's prompt.
    socket.fakeMessage({
      event: "user_message", chat_id: "away", turn_id: "turn-1", text: "Remote session note",
      provenance: { session_message: { message_id: "m1", source_key: "other", source_label: "Other" } },
    });
    expect(client.readTurnPrompt("away", "turn-1")).toBe("What is the weather in Nanjing?");
    // Injected follow-up guidance updates the prompt for the active turn.
    socket.fakeMessage({
      event: "user_message", chat_id: "away", turn_id: "follow-up", active_turn_id: "turn-1", text: "Include wind speed too",
    });
    expect(client.readTurnPrompt("away", "turn-1")).toBe("Include wind speed too");
    socket.fakeMessage({ event: "turn_end", chat_id: "away", turn_id: "turn-1", outcome: "completed" });
    expect(observed).toEqual(["Include wind speed too"]);
    expect(client.readTurnPrompt("away", "turn-1")).toBeUndefined();
    client.close();
  });
  it("ignores in-flight task notices after a Temporary Chat is discarded", async () => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    const created = client.newTemporaryChat();
    socket.fakeMessage({ event: "attached", chat_id: "temporary", temporary: true, request_id: lastRequestId(socket) });
    await created;
    const notice = vi.fn();
    client.onTaskNotice(notice);
    client.sendMessage("temporary", "work", undefined, { turnId: "temporary-turn" });
    client.discardTemporaryChat("temporary");
    socket.fakeMessage({ event: "turn_end", chat_id: "temporary", turn_id: "temporary-turn" });
    expect(notice).not.toHaveBeenCalled();
    client.attach("regular");
    const event = { event: "turn_end", chat_id: "regular", turn_id: "regular-turn" };
    socket.fakeMessage(event);
    expect(notice).toHaveBeenCalledWith({ event, temporary: false });
    client.close();
  });
  it("retains a larger replay tail for temporary chats and clears it on discard", async () => {
    const client = new NanobotClient({
      url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    const created = client.newTemporaryChat();
    socket.fakeMessage({ event: "attached", chat_id: "temporary", temporary: true, request_id: lastRequestId(socket) });
    await created;
    for (let index = 0; index < 2_010; index++) {
      for (const chatId of ["regular", "temporary"]) {
        socket.fakeMessage({ event: "delta", chat_id: chatId, text: String(index) });
      }
    }
    for (let index = 2_010; index < 20_010; index++) {
      socket.fakeMessage({ event: "delta", chat_id: "temporary", text: String(index) });
    }
    const regular = vi.fn();
    const temporary: string[] = [];
    client.onTranscript("regular", regular);
    const unsubscribe = client.onTranscript("temporary", (event) => {
      if (event.event === "delta") temporary.push(event.text);
    });
    expect(regular).toHaveBeenCalledTimes(2_000);
    expect(regular.mock.calls[0][0].text).toBe("10");
    expect(temporary).toHaveLength(20_000);
    expect(temporary[0]).toBe("10");
    expect(temporary.at(-1)).toBe("20009");
    unsubscribe();
    socket.fakeMessage({ event: "delta", chat_id: "temporary", text: "discard me" });
    client.discardTemporaryChat("temporary");
    const discarded = vi.fn();
    client.onTranscript("temporary", discarded);
    expect(discarded).not.toHaveBeenCalled();
    client.close();
  });

  it.each(["recovery_state", "attached"] as const)("waits for a canonical running identity after unscoped %s starts a new recovery", (event) => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "recovery:old-recovery", status: "running", started_at: 100 });
    socket.fakeMessage({ event: "turn_end", chat_id: "chat", turn_id: "recovery:old-recovery" });
    const state = { status: "resuming", recovery_id: "new-recovery", attempts: 1 };
    socket.fakeMessage(event === "recovery_state"
      ? { event, chat_id: "chat", ...state }
      : { event, chat_id: "chat", recovery_state: state });
    expect(client.getRunState("chat")).toMatchObject({ active: true, unsettled: false, latestTurnId: "recovery:old-recovery" });
    client.fenceCanonicalCompletedTurns("chat", ["recovery:old-recovery"]);
    expect(client.getRunState("chat")).toMatchObject({ active: true, unsettled: false, latestTurnId: "recovery:old-recovery" });
    socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "recovery:new-recovery", status: "running", started_at: 200 });
    expect(client.getRunState("chat")).toMatchObject({ active: true, unsettled: true,
      latestTurnId: "recovery:new-recovery", startedAt: 200 });
    client.close();
  });

  it.each(["recovery_state", "attached"] as const)("prefers an explicit turn_id over recovery_id on %s", (event) => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "turn-explicit", status: "running", started_at: 100 });
    socket.fakeMessage({ event: "turn_end", chat_id: "chat", turn_id: "turn-explicit" });
    const state = { status: "resuming", recovery_id: "new-recovery", attempts: 1 };
    socket.fakeMessage(event === "recovery_state"
      ? { event, chat_id: "chat", turn_id: "turn-explicit", ...state }
      : { event, chat_id: "chat", turn_id: "turn-explicit", recovery_state: state });
    expect(client.getRunState("chat")).toMatchObject({ active: false, unsettled: false, latestTurnId: "turn-explicit" });
    client.close();
  });

  it("delivers a recovered state after the recovery turn ends", () => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    const received = vi.fn();
    client.onTranscript("chat", received);
    socket.fakeMessage({ event: "recovery_state", chat_id: "chat", status: "resuming", recovery_id: "r1" });
    socket.fakeMessage({ event: "turn_end", chat_id: "chat", turn_id: "recovery:r1" });
    const recovered = { event: "recovery_state", chat_id: "chat", status: "recovered", recovery_id: "r1", reason: "continued" };
    socket.fakeMessage(recovered);
    expect(received).toHaveBeenCalledWith(recovered);
    expect(client.getRunState("chat").active).toBe(false);
    client.close();
  });

  it("allows Continue after fragment completion and loop guard, preserving the reused canonical id's live content", () => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    socket.fakeMessage({ event: "recovery_state", chat_id: "chat", status: "resuming", recovery_id: "r1", attempts: 1 });
    socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "recovery:r1", status: "running", started_at: 100 });
    client.settleCompletedRunLifecycle("chat", ["recovery:r1"]);
    socket.fakeMessage({ event: "attached", chat_id: "chat", recovery_state: {
      status: "awaiting_user", recovery_id: "r1", reason: "loop_guard", attempts: 1,
    } });
    expect(client.getRunState("chat").active).toBe(false);
    socket.fakeMessage({ event: "recovery_state", chat_id: "chat", status: "resuming", recovery_id: "r1", attempts: 2 });
    expect(client.getRunState("chat").active).toBe(true);
    const content = { event: "delta", chat_id: "chat", turn_id: "recovery:r1", text: "Continued output" };
    socket.fakeMessage(content);
    const replay = vi.fn();
    client.onTranscript("chat", replay);
    expect(replay).toHaveBeenCalledWith(content);
    socket.fakeMessage({ event: "turn_end", chat_id: "chat", turn_id: "recovery:r1" });
    expect(client.getRunState("chat").active).toBe(false);
    client.close();
  });

  it("reconciles simultaneous client submissions to the gateway-owned turn", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();

    client.sendMessage("shared-chat", "from terminal B", undefined, {
      turnId: "turn-b",
    });
    expect(client.getRunTurnId("shared-chat")).toBe("turn-b");

    socket.fakeMessage({
      event: "message_accepted",
      chat_id: "shared-chat",
      turn_id: "turn-b",
      active_turn_id: "turn-a",
      starts_turn: false,
      started_at: 1_700_000_000,
    });

    expect(client.getRunTurnId("shared-chat")).toBe("turn-a");
    expect(client.getRunState("shared-chat").startedAt).toBe(1_700_000_000);
    expect(client.hasUnsettledRun("shared-chat")).toBe(true);
  });

  it("correlates successful WebUI mutation replies by request id", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();

    const pending = client.requestMutation<{ saved: boolean }>(
      "settings.provider.update",
      { provider: "openrouter", apiKey: "secret" },
    );
    const frame = JSON.parse(socket.sent.at(-1) as string);
    expect(frame).toMatchObject({
      type: "webui_request",
      action: "settings.provider.update",
      payload: { provider: "openrouter", apiKey: "secret" },
    });
    expect(frame.request_id).toEqual(expect.any(String));

    socket.fakeMessage({
      event: "webui_response",
      request_id: frame.request_id,
      ok: true,
      result: { saved: true },
    });

    await expect(pending).resolves.toEqual({ saved: true });
  });

  it("surfaces correlated WebUI mutation errors with status", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();

    const pending = client.requestMutation("settings.channel.configure", {});
    const requestId = JSON.parse(socket.sent.at(-1) as string).request_id;
    socket.fakeMessage({
      event: "webui_response",
      request_id: requestId,
      ok: false,
      error: { status: 400, message: "missing channel name" },
    });

    await expect(pending).rejects.toMatchObject({
      status: 400,
      message: "missing channel name",
    });
  });

  it("times out WebUI mutations without replaying them", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();

    const pending = expect(
      client.requestMutation("skill.install", { skill: "docs" }, 25),
    ).rejects.toMatchObject({
      status: 504,
      message: "WebUI request timed out after 25ms",
    });
    expect(socket.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(25);

    await pending;
    expect(socket.sent).toHaveLength(1);
  });

  it("rejects in-flight WebUI mutations when the socket closes", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();

    const pending = client.requestMutation("session.delete", {
      key: "websocket:chat-1",
    });
    socket.fakeCloseWithCode(1006);

    await expect(pending).rejects.toMatchObject({
      status: 503,
      message: "Socket closed before WebUI response",
    });
  });

  it("replays the exact serialized mutation frame after reconnect", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: true,
      maxBackoffMs: 10,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    const firstSocket = lastSocket();
    firstSocket.fakeOpen();

    const payload = { id: "daily-summary", options: { force: false } };
    const pending = client.requestMutation<{ ran: boolean }>("automation.run", payload);
    const frame = firstSocket.sent.at(-1) as string;
    const requestId = JSON.parse(frame).request_id;
    payload.id = "weekly-summary";
    payload.options.force = true;
    const settled = expect(pending).resolves.toEqual({ ran: true });
    firstSocket.fakeCloseWithCode(1006);

    await vi.advanceTimersByTimeAsync(20);
    const retrySocket = lastSocket();
    retrySocket.fakeOpen();
    expect(retrySocket.sent).toEqual([frame]);
    retrySocket.fakeMessage({
      event: "webui_response",
      request_id: requestId,
      ok: true,
      result: { ran: true },
    });

    await settled;
  });

  it("does not retry a WebUI mutation after its timeout expires", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: true,
      maxBackoffMs: 1_000,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    const firstSocket = lastSocket();
    firstSocket.fakeOpen();

    const pending = expect(
      client.requestMutation("skill.install", { skill: "docs" }, 25),
    ).rejects.toMatchObject({ status: 504 });
    firstSocket.fakeCloseWithCode(1006);
    await vi.advanceTimersByTimeAsync(25);
    await pending;

    await vi.advanceTimersByTimeAsync(1_000);
    const retrySocket = lastSocket();
    retrySocket.fakeOpen();
    expect(retrySocket.sent).toEqual([]);
  });

  it("does not queue WebUI mutations before the authenticated socket opens", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();

    await expect(client.requestMutation("settings.agent.update", {})).rejects.toMatchObject({
      status: 503,
      message: "WebUI connection is not open",
    });
    expect(lastSocket().sent).toEqual([]);
  });

  it("keeps temporary chats out of attachment and reconnect state", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const chatId = "temp-server-id";
    client.connect();
    lastSocket().fakeOpen();
    const creation = client.newTemporaryChat();
    expect(JSON.parse(lastSocket().sent.at(-1) as string)).toEqual({
      type: "new_temporary_chat", request_id: expect.any(String),
    });
    lastSocket().fakeMessage({ event: "attached", chat_id: chatId, temporary: true, request_id: lastRequestId() });
    await expect(creation).resolves.toBe(chatId);
    lastSocket().sent = [];
    client.onChat(chatId, vi.fn());
    client.sendMessage(chatId, "hello", undefined, { turnId: "turn-1" });
    expect(client.getUnsettledRunChatIds()).toEqual([]);

    expect(lastSocket().sent.map((raw) => JSON.parse(raw))).toEqual([
      {
        type: "message",
        chat_id: chatId,
        content: "hello",
        turn_id: "turn-1",
        webui: true,
      },
    ]);

    client.discardTemporaryChat(chatId);
    expect(JSON.parse(lastSocket().sent.at(-1) as string)).toEqual({
      type: "discard_temporary_chat",
      chat_id: chatId,
    });
  });

  it("waits for the temporary attachment when creating a temporary chat", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();

    const creation = client.newTemporaryChat();
    let resolved = false;
    void creation.then(() => { resolved = true; });
    lastSocket().fakeMessage({ event: "attached", chat_id: "ordinary-chat" });
    await Promise.resolve();
    expect(resolved).toBe(false);

    lastSocket().fakeMessage({
      event: "attached",
      chat_id: "server-temporary-chat",
      request_id: lastRequestId(),
      temporary: true,
    });
    await expect(creation).resolves.toBe("server-temporary-chat");
  });

  it("forgets every temporary chat when the socket drops", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: true,
      maxBackoffMs: 1,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const firstHandler = vi.fn();
    const secondHandler = vi.fn();
    client.connect();
    lastSocket().fakeOpen();
    const firstCreation = client.newTemporaryChat();
    lastSocket().fakeMessage({
      event: "attached",
      chat_id: "temp-drop-a",
      request_id: lastRequestId(),
      temporary: true,
    });
    await firstCreation;
    const secondCreation = client.newTemporaryChat();
    lastSocket().fakeMessage({
      event: "attached",
      chat_id: "temp-drop-b",
      request_id: lastRequestId(),
      temporary: true,
    });
    await secondCreation;
    lastSocket().sent = [];
    client.onTranscript("temp-drop-a", firstHandler);
    client.onChat("temp-drop-b", secondHandler);
    firstHandler.mockClear();
    secondHandler.mockClear();
    lastSocket().close();

    await vi.advanceTimersByTimeAsync(1);
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "message",
      chat_id: "temp-drop-a",
      text: "stale first chat",
    });
    lastSocket().fakeMessage({
      event: "message",
      chat_id: "temp-drop-b",
      text: "stale second chat",
    });

    expect(lastSocket().sent).toEqual([]);
    expect(firstHandler).not.toHaveBeenCalled();
    expect(secondHandler).not.toHaveBeenCalled();
  });

  it("routes events to the matching chat handler", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const handler = vi.fn();
    client.onChat("chat-a", handler);
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({ event: "message", chat_id: "chat-a", text: "hi" });
    lastSocket().fakeMessage({ event: "message", chat_id: "chat-b", text: "no" });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toMatchObject({
      event: "message",
      chat_id: "chat-a",
      text: "hi",
    });
  });

  it("routes message acceptance acknowledgements to the matching chat handler", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const handler = vi.fn();
    client.onChat("chat-ack", handler);
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-ack", "hello", undefined, { turnId: "turn-ack" });

    lastSocket().fakeMessage({
      event: "message_accepted",
      chat_id: "chat-ack",
      turn_id: "turn-ack",
    });

    expect(handler).toHaveBeenCalledWith({
      event: "message_accepted",
      chat_id: "chat-ack",
      turn_id: "turn-ack",
    });
  });

  it("can swap the socket factory when the runtime URL changes", () => {
    const browserFactory = vi.fn(
      (url: string) => new FakeSocket(`browser:${url}`) as unknown as WebSocket,
    );
    const hostFactory = vi.fn(
      (url: string) => new FakeSocket(`host:${url}`) as unknown as WebSocket,
    );
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: browserFactory,
    });

    client.connect();
    expect(lastSocket().url).toBe("browser:ws://test");
    client.close();
    client.updateUrl("nanobot-host://engine/", hostFactory);
    client.connect();

    expect(hostFactory).toHaveBeenCalledWith("nanobot-host://engine/");
    expect(lastSocket().url).toBe("host:nanobot-host://engine/");
  });

  it("uses the host socket bridge for native host URLs", async () => {
    const socketEvents: {
      handler?: (event: { id: string; type: "open" | "close" | "error"; message?: string }) => void;
    } = {};
    const openSocket = vi.fn(async () => "host-socket-1");
    Object.defineProperty(window, "nanobotHost", {
      configurable: true,
      value: {
        openSocket,
        sendSocket: vi.fn(async () => undefined),
        closeSocket: vi.fn(async () => undefined),
        onSocketEvent: vi.fn((handler) => {
          socketEvents.handler = handler;
          return vi.fn();
        }),
      },
    });
    const client = new NanobotClient({
      url: "nanobot-host://engine/",
      reconnect: false,
    });
    const status = vi.fn();
    client.onStatus(status);

    client.connect();
    await Promise.resolve();
    socketEvents.handler?.({ id: "host-socket-1", type: "open" });

    expect(openSocket).toHaveBeenCalledWith("nanobot-host://engine/");
    expect(status).toHaveBeenLastCalledWith("open");
  });

  it("buffers transcript events independently of live observers", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({ event: "delta", chat_id: "chat-queue", text: "a" });
    const observer = vi.fn();
    const secondObserver = vi.fn();
    client.onChat("chat-queue", observer);
    client.onChat("chat-queue", secondObserver);
    expect(observer).not.toHaveBeenCalled();
    expect(secondObserver).not.toHaveBeenCalled();
    lastSocket().fakeMessage({ event: "delta", chat_id: "chat-queue", text: "b" });
    const handler = vi.fn();
    client.onTranscript("chat-queue", handler);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[0][0]).toMatchObject({ event: "delta", text: "a" });
    expect(handler.mock.calls[1][0]).toMatchObject({ event: "delta", text: "b" });
    lastSocket().fakeMessage({ event: "delta", chat_id: "chat-queue", text: "c" });
    expect(handler).toHaveBeenCalledTimes(3);
    for (const listener of [observer, secondObserver]) {
      expect(listener.mock.calls.map(([event]) => event.text)).toEqual(["b", "c"]);
    }
  });

  it("records goal_status run strip without an onChat subscriber", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-strip",
      status: "running",
      started_at: 12_345,
    });
    expect(client.getRunState("chat-strip").startedAt).toBe(12_345);
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-strip",
      status: "idle",
    });
    expect(client.getRunState("chat-strip").startedAt).toBeNull();
  });

  it("clears the local run strip immediately when a stop is requested", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const handler = vi.fn();
    client.onRunStatus(handler);
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-stop",
      status: "running",
      started_at: 12_345,
      turn_id: "turn-stop",
    });

    client.finishRunLocally("chat-stop");

    expect(client.getRunState("chat-stop").startedAt).toBeNull();
    expect(client.hasUnsettledRun("chat-stop")).toBe(false);
    expect(client.isRunCompleted("chat-stop", "turn-stop")).toBe(true);
    expect(handler).toHaveBeenLastCalledWith("chat-stop", expect.objectContaining({ active: false, startedAt: null }));
  });

  it("preserves durable run clocks and identities through transport reconnect", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: true,
      maxBackoffMs: 10,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const handler = vi.fn();
    client.onRunStatus(handler);
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-strip",
      turn_id: "turn-strip",
      status: "running",
      started_at: 12_345,
    });

    lastSocket().close();

    expect(client.status).toBe("reconnecting");
    expect(client.getRunState("chat-strip").startedAt).toBe(12_345);
    expect(client.getRunTurnId("chat-strip")).toBe("turn-strip");
    expect(client.isRunCompleted("chat-strip", "turn-strip")).toBe(false);
    expect(client.getUnsettledRunChatIds()).toEqual(["chat-strip"]);
    expect(handler).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(FakeSocket.instances.length).toBeGreaterThan(1);
    lastSocket().fakeOpen();
    expect(client.getRunState("chat-strip").startedAt).toBe(12_345);
    expect(handler).toHaveBeenCalledTimes(1);
    lastSocket().fakeMessage({
      event: "turn_end", chat_id: "chat-strip", turn_id: "turn-strip",
    });
    expect(client.getRunState("chat-strip").startedAt).toBeNull();
    expect(client.getUnsettledRunChatIds()).toEqual([]);
    expect(client.isRunCompleted("chat-strip", "turn-strip")).toBe(true);
    expect(client.isRunCompleted("another-chat", "turn-strip")).toBe(false);
    expect(handler).toHaveBeenLastCalledWith("chat-strip", expect.objectContaining({ active: false, startedAt: null }));
    client.close();
  });

  it("clears run strip when a turn_end arrives without idle", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const handler = vi.fn();
    client.onRunStatus(handler);
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-strip",
      status: "running",
      started_at: 12_345,
    });
    lastSocket().fakeMessage({
      event: "turn_end",
      chat_id: "chat-strip",
    });
    expect(client.getRunState("chat-strip").startedAt).toBeNull();
    expect(handler).toHaveBeenLastCalledWith("chat-strip", expect.objectContaining({ active: false, startedAt: null }));
  });

  it("rejects a completed snapshot when a newer run is not represented", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    const requestGeneration = client.getRunGeneration("chat-race");

    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-race",
      status: "running",
      started_at: 12_345,
      turn_id: "turn-new",
    });

    expect(
      client.reconcileCanonicalCompletion("chat-race", requestGeneration, ["turn-old"]),
    ).toBe(false);
    expect(client.getRunState("chat-race").startedAt).toBe(12_345);
  });

  it.each(["canonical", "fence"] as const)("settles an older completed turn without stopping its newer owner via %s", (source) => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    socket.fakeMessage({ event: "goal_status", chat_id: "chat-race", turn_id: "old", status: "running", started_at: 100 });
    const generation = client.getRunGeneration("chat-race");
    socket.fakeMessage({ event: "goal_status", chat_id: "chat-race", turn_id: "new", status: "running", started_at: 200 });
    const newerRun = client.getRunState("chat-race");
    const received = vi.fn();
    client.onChat("chat-race", received);

    if (source === "canonical") {
      expect(client.reconcileCanonicalCompletion("chat-race", generation, ["old"], {
        observedTurnIds: ["old"], hasPendingToolCalls: false, activeTurnId: null, completionIdsProvided: true,
      })).toBe(false);
    } else client.fenceCanonicalCompletedTurns("chat-race", ["old"]);
    expect(client.isRunCompleted("chat-race", "old")).toBe(true);
    expect(client.getRunState("chat-race")).toEqual(newerRun);
    socket.fakeMessage({ event: "turn_end", chat_id: "chat-race", turn_id: "old" });
    expect(client.getRunState("chat-race")).toEqual(newerRun);
    const live = { event: "delta", chat_id: "chat-race", turn_id: "new", text: "New answer" };
    socket.fakeMessage(live);
    expect(received).toHaveBeenCalledWith(live);
    socket.fakeMessage({ event: "turn_end", chat_id: "chat-race", turn_id: "new" });
    socket.fakeMessage({ event: "goal_status", chat_id: "chat-race", turn_id: "new", status: "idle" });
    expect(client.getRunState("chat-race")).toMatchObject({ active: false, unsettled: false, startedAt: null });
    expect(client.getUnsettledRunChatIds()).toEqual([]);
    client.close();
  });

  it("notifies subscribers when a completion fence settles the latest run without its terminal frame", () => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "done", status: "running", started_at: 100 });
    const handler = vi.fn();
    client.onRunStatus(handler);
    client.fenceCanonicalCompletedTurns("chat", ["done"]);
    expect(client.getRunState("chat")).toMatchObject({ active: false, unsettled: false, latestTurnId: "done", startedAt: null });
    expect(handler).toHaveBeenLastCalledWith("chat", expect.objectContaining({ active: false, unsettled: false, startedAt: null }));
    socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "done", status: "running", started_at: 999 });
    expect(client.getRunState("chat").active).toBe(false);
    client.close();
  });

  it("rejects a user-only snapshot for a submitted turn that has not completed", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-submitted", "question", undefined, { turnId: "turn-submitted" });
    const requestGeneration = client.getRunGeneration("chat-submitted");

    expect(
      client.reconcileCanonicalCompletion("chat-submitted", requestGeneration, []),
    ).toBe(false);
  });

  it("sends bang commands with a receipt without taking over an active run or replaying on reconnect", async () => {
    const client = new NanobotClient({ url: "ws://test", socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    socket.fakeMessage({ event: "goal_status", chat_id: "shell", status: "running", turn_id: "agent", started_at: 12_345 });
    const run = client.getRunState("shell");
    const pending = client.sendUserShellCommand("shell", "!pwd", { turnId: "bang" });
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ type: "message", chat_id: "shell", content: "!pwd", turn_id: "bang", webui: true, user_shell: true });
    socket.fakeMessage({ event: "message_accepted", chat_id: "shell", turn_id: "bang", starts_turn: false, active_turn_id: "agent", started_at: 12_345 });
    await expect(pending).resolves.toBeUndefined();
    socket.fakeMessage({ event: "message", chat_id: "shell", turn_id: "bang", text: "Exit code: 0" });
    expect(client.getRunState("shell")).toEqual(run);
    socket.close();
    await vi.advanceTimersByTimeAsync(1_000);
    lastSocket().fakeOpen();
    expect(lastSocket().sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === "message")).toEqual([]);
    client.close();
  });

  it.each(["disconnected", "write failure"])("does not queue a failed bang command for reconnect: %s", async (failure) => {
    const client = new NanobotClient({ url: "ws://test", socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    if (failure === "write failure") {
      socket.fakeOpen();
      vi.spyOn(socket, "send").mockImplementationOnce(() => { throw new Error("send failed"); });
    }
    await expect(client.sendUserShellCommand("shell", "!pwd", { turnId: "bang" })).rejects.toThrow();
    expect(client.getRunState("shell").active).toBe(false);
    socket.close();
    await vi.advanceTimersByTimeAsync(1_000);
    lastSocket().fakeOpen();
    expect(lastSocket().sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === "message")).toEqual([]);
    client.close();
  });

  it("reports a gateway-rejected bang command to its receipt waiter", async () => {
    const client = new NanobotClient({ url: "ws://test", socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    const pending = client.sendUserShellCommand("shell", "!pwd", { turnId: "bang" });
    socket.fakeMessage({ event: "error", chat_id: "shell", turn_id: "bang", detail: "workspace_scope_rejected", reason: "Workspace unavailable" });
    await expect(pending).rejects.toThrow("Workspace unavailable");
    client.close();
  });

  it("does not register injected guidance as an independently unsettled run", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-guidance",
      status: "running",
      started_at: 12_345,
      turn_id: "turn-active",
    });
    const requestGeneration = client.getRunGeneration("chat-guidance");

    client.sendMessage("chat-guidance", "focus on sources", undefined, {
      turnId: "turn-guidance",
      startsNewRun: false,
    });

    expect(client.getRunGeneration("chat-guidance")).toBe(requestGeneration);
    expect(
      client.reconcileCanonicalCompletion(
        "chat-guidance",
        requestGeneration,
        ["turn-active"],
        {
          observedTurnIds: ["turn-active", "turn-guidance"],
          hasPendingToolCalls: false,
          activeTurnId: null,
          completionIdsProvided: true,
        },
      ),
    ).toBe(true);
  });

  it("accepts an explicitly completed turn with no assistant row", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-empty-answer", "question", undefined, {
      turnId: "turn-empty-answer",
    });
    const requestGeneration = client.getRunGeneration("chat-empty-answer");

    expect(
      client.reconcileCanonicalCompletion(
        "chat-empty-answer",
        requestGeneration,
        ["turn-empty-answer"],
      ),
    ).toBe(true);
  });

  it.each([
    "message_rejected",
    "attachment_rejected",
    "workspace_scope_rejected",
  ])("settles a specifically rejected outbound turn (%s)", (detail) => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-rejected", "question", undefined, {
      turnId: "turn-rejected",
    });
    const requestGeneration = client.getRunGeneration("chat-rejected");

    expect(
      client.reconcileCanonicalCompletion("chat-rejected", requestGeneration, []),
    ).toBe(false);

    lastSocket().fakeMessage({
      event: "error",
      chat_id: "chat-rejected",
      turn_id: "turn-rejected",
      detail,
      reason: "policy",
    });

    expect(
      client.reconcileCanonicalCompletion("chat-rejected", requestGeneration, []),
    ).toBe(true);
  });

  it("does not let an older rejection settle or stop a newer run", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-rejection-race", "first", undefined, {
      turnId: "turn-old",
    });
    client.sendMessage("chat-rejection-race", "second", undefined, {
      turnId: "turn-new",
    });
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-rejection-race",
      status: "running",
      started_at: 2_000,
      turn_id: "turn-new",
    });
    const requestGeneration = client.getRunGeneration("chat-rejection-race");

    lastSocket().fakeMessage({
      event: "error",
      chat_id: "chat-rejection-race",
      turn_id: "turn-old",
      detail: "message_rejected",
      reason: "text_too_large",
    });

    expect(client.getRunState("chat-rejection-race").startedAt).toBe(2_000);
    expect(
      client.reconcileCanonicalCompletion("chat-rejection-race", requestGeneration, []),
    ).toBe(false);
  });

  it("restores the previous turn clock when the newer running turn is rejected", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-reject-newer-clock", "first", undefined, {
      turnId: "turn-clock-first",
    });
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-reject-newer-clock",
      status: "running",
      started_at: 1_000,
      turn_id: "turn-clock-first",
    });
    client.sendMessage("chat-reject-newer-clock", "second", undefined, {
      turnId: "turn-clock-second",
    });
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-reject-newer-clock",
      status: "running",
      started_at: 2_000,
      turn_id: "turn-clock-second",
    });

    lastSocket().fakeMessage({
      event: "error",
      chat_id: "chat-reject-newer-clock",
      turn_id: "turn-clock-second",
      detail: "message_rejected",
    });

    expect(client.getRunState("chat-reject-newer-clock").startedAt).toBe(1_000);
    expect(client.hasUnsettledRun("chat-reject-newer-clock")).toBe(true);
  });

  it("rolls back lifecycle sends that close 1009 before server acceptance", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
    client.onError((error) => errors.push(error));
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-too-big", "oversized", undefined, {
      turnId: "turn-too-big",
    });
    const requestGeneration = client.getRunGeneration("chat-too-big");

    lastSocket().fakeCloseWithCode(1009);

    expect(errors).toEqual([{
      kind: "message_too_big",
      chatId: "chat-too-big",
      turnId: "turn-too-big",
    }]);
    expect(
      client.reconcileCanonicalCompletion("chat-too-big", requestGeneration, []),
    ).toBe(true);
  });

  it("preserves an accepted older run when a newer send closes 1009", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
    client.onError((error) => errors.push(error));
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-too-big-race", "first", undefined, {
      turnId: "turn-accepted",
    });
    lastSocket().fakeMessage({
      event: "message_accepted",
      chat_id: "chat-too-big-race",
      turn_id: "turn-accepted",
    });
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-too-big-race",
      status: "running",
      started_at: 1_000,
      turn_id: "turn-accepted",
    });
    client.sendMessage("chat-too-big-race", "oversized", undefined, {
      turnId: "turn-rejected",
    });
    const requestGeneration = client.getRunGeneration("chat-too-big-race");

    lastSocket().fakeCloseWithCode(1009);

    expect(errors).toEqual([{
      kind: "message_too_big",
      chatId: "chat-too-big-race",
      turnId: "turn-rejected",
    }]);
    expect(client.getRunState("chat-too-big-race").startedAt).toBe(1_000);
    expect(
      client.reconcileCanonicalCompletion(
        "chat-too-big-race",
        requestGeneration,
        [],
      ),
    ).toBe(false);
  });

  it("does not roll back a lifecycle send after its acceptance ACK", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-accepted", "question", undefined, {
      turnId: "turn-accepted",
    });
    const requestGeneration = client.getRunGeneration("chat-accepted");
    lastSocket().fakeMessage({
      event: "message_accepted",
      chat_id: "chat-accepted",
      turn_id: "turn-accepted",
    });

    lastSocket().fakeCloseWithCode(1009);

    expect(
      client.reconcileCanonicalCompletion("chat-accepted", requestGeneration, []),
    ).toBe(false);
  });

  it("preflights exact websocket frame bytes and rejects only the oversized turn", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      maxFrameBytes: 180,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
    client.onError((error) => errors.push(error));
    client.connect();
    lastSocket().fakeOpen();
    const sentBefore = lastSocket().sent.length;

    client.sendMessage("chat-preflight-size", "x".repeat(500), undefined, {
      turnId: "turn-preflight-size",
    });

    expect(lastSocket().sent).toHaveLength(sentBefore);
    expect(client.hasUnsettledRun("chat-preflight-size")).toBe(false);
    expect(errors).toEqual([{
      kind: "message_too_big",
      chatId: "chat-preflight-size",
      turnId: "turn-preflight-size",
    }]);
  });

  it("does not attribute a fallback 1009 close across multiple unacknowledged chats", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
    client.onError((error) => errors.push(error));
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-size-a", "first", undefined, { turnId: "turn-size-a" });
    client.sendMessage("chat-size-b", "second", undefined, { turnId: "turn-size-b" });

    lastSocket().fakeCloseWithCode(1009);

    expect(errors).toEqual([{ kind: "message_too_big" }]);
    expect(client.hasUnsettledRun("chat-size-a")).toBe(true);
    expect(client.hasUnsettledRun("chat-size-b")).toBe(true);
  });

  it("does not attribute 1009 to an unacknowledged message when another frame followed it", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
    client.onError((error) => errors.push(error));
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-before-audio", "question", undefined, {
      turnId: "turn-before-audio",
    });
    const transcription = client.transcribeAudio("data:audio/webm;base64,AAAA");

    lastSocket().fakeCloseWithCode(1009);

    await expect(transcription).rejects.toThrow("socket closed");
    expect(errors).toEqual([{ kind: "message_too_big" }]);
    expect(client.hasUnsettledRun("chat-before-audio")).toBe(true);
  });

  it("settles an unknown send absent from an idle canonical snapshot after disconnect", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-never-arrived", "question", undefined, {
      turnId: "turn-never-arrived",
    });
    const requestGeneration = client.getRunGeneration("chat-never-arrived");

    lastSocket().close();

    const snapshot = {
      observedTurnIds: [],
      hasPendingToolCalls: false,
      activeTurnId: null,
    };
    expect(
      client.canReconcileCanonicalCompletion(
        "chat-never-arrived",
        requestGeneration,
        [],
        snapshot,
      ),
    ).toBe(true);
    expect(
      client.reconcileCanonicalCompletion(
        "chat-never-arrived",
        requestGeneration,
        [],
        snapshot,
      ),
    ).toBe(true);
    expect(client.hasUnsettledRun("chat-never-arrived")).toBe(false);
  });

  it("keeps an ACK-lost observed turn active, then settles it from an idle snapshot", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-ack-lost", "question", undefined, {
      turnId: "turn-ack-lost",
    });
    const requestGeneration = client.getRunGeneration("chat-ack-lost");
    lastSocket().close();

    expect(
      client.canReconcileCanonicalCompletion(
        "chat-ack-lost",
        requestGeneration,
        [],
        {
          observedTurnIds: ["turn-ack-lost"],
          hasPendingToolCalls: true,
          activeTurnId: "turn-ack-lost",
        },
      ),
    ).toBe(false);
    expect(
      client.reconcileCanonicalCompletion(
        "chat-ack-lost",
        requestGeneration,
        [],
        {
          observedTurnIds: ["turn-ack-lost"],
          hasPendingToolCalls: false,
          activeTurnId: null,
        },
      ),
    ).toBe(true);
    expect(client.hasUnsettledRun("chat-ack-lost")).toBe(false);
  });

  it("requires a supplied completion identity before closing an observed lifecycle turn", () => {
    const client = new NanobotClient({
      url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const received = vi.fn();
    client.onChat("chat-authority", received);
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-authority", "question", undefined, { turnId: "turn-authority" });
    const requestGeneration = client.getRunGeneration("chat-authority");
    lastSocket().fakeMessage({
      event: "goal_status", chat_id: "chat-authority", turn_id: "turn-authority",
      status: "running", started_at: 123,
    });
    const snapshot = {
      observedTurnIds: ["turn-authority"], hasPendingToolCalls: false,
      activeTurnId: null, completionIdsProvided: true,
    };
    expect(client.canReconcileCanonicalCompletion("chat-authority", requestGeneration, [], snapshot)).toBe(false);
    expect(client.reconcileCanonicalCompletion("chat-authority", requestGeneration, [], snapshot)).toBe(false);
    expect(client.getRunState("chat-authority").startedAt).toBe(123);
    expect(client.hasUnsettledRun("chat-authority")).toBe(true);
    received.mockClear();
    lastSocket().fakeMessage({ event: "delta", chat_id: "chat-authority", turn_id: "turn-authority", text: "Still running" });
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ event: "delta", text: "Still running" }));
    expect(client.reconcileCanonicalCompletion(
      "chat-authority", requestGeneration, ["turn-authority"], snapshot,
    )).toBe(true);
    expect(client.hasUnsettledRun("chat-authority")).toBe(false);
  });

  it("settles an accepted turn that never reached running from canonical idle", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-accepted-idle", "question", undefined, {
      turnId: "turn-accepted-idle",
    });
    const requestGeneration = client.getRunGeneration("chat-accepted-idle");
    lastSocket().fakeMessage({
      event: "message_accepted",
      chat_id: "chat-accepted-idle",
      turn_id: "turn-accepted-idle",
    });

    expect(
      client.reconcileCanonicalCompletion(
        "chat-accepted-idle",
        requestGeneration,
        [],
        {
          observedTurnIds: ["turn-accepted-idle"],
          hasPendingToolCalls: false,
          activeTurnId: null,
        },
      ),
    ).toBe(true);
    expect(client.hasUnsettledRun("chat-accepted-idle")).toBe(false);
  });

  it("does not let a pre-send idle response erase a newly accepted turn", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    const requestGeneration = client.getRunGeneration("chat-stale-idle");
    client.sendMessage("chat-stale-idle", "question", undefined, {
      turnId: "turn-after-request",
    });
    lastSocket().fakeMessage({
      event: "message_accepted",
      chat_id: "chat-stale-idle",
      turn_id: "turn-after-request",
    });

    expect(
      client.reconcileCanonicalCompletion(
        "chat-stale-idle",
        requestGeneration,
        [],
        {
          observedTurnIds: [],
          hasPendingToolCalls: false,
          activeTurnId: null,
        },
      ),
    ).toBe(false);
    expect(client.hasUnsettledRun("chat-stale-idle")).toBe(true);
  });

  it("correlates a legacy rejection only to one currently sent turn", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
    client.onError((error) => errors.push(error));
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-legacy-reject", "question", undefined, {
      turnId: "turn-legacy-reject",
    });

    lastSocket().fakeMessage({
      event: "error",
      chat_id: "chat-legacy-reject",
      detail: "message_rejected",
      reason: "text_too_large",
    });

    expect(client.hasUnsettledRun("chat-legacy-reject")).toBe(false);
    expect(errors).toEqual([expect.objectContaining({
      kind: "turn_rejected",
      chatId: "chat-legacy-reject",
      turnId: "turn-legacy-reject",
    })]);
  });

  it("correlates legacy lifecycle completion when exactly one turn is unsettled", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const handler = vi.fn();
    client.onChat("chat-legacy-idle", handler);
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-legacy-idle", "question", undefined, {
      turnId: "turn-legacy-idle",
    });
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-legacy-idle",
      status: "running",
      started_at: 4321,
    });

    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-legacy-idle",
      status: "idle",
    });

    expect(client.hasUnsettledRun("chat-legacy-idle")).toBe(false);
    expect(client.getRunState("chat-legacy-idle").startedAt).toBeNull();
    expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({
      event: "goal_status",
      status: "idle",
      turn_id: "turn-legacy-idle",
    }));
  });

  it("does not apply an uncorrelated legacy idle to multiple unsettled turns", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const handler = vi.fn();
    client.onChat("chat-legacy-ambiguous", handler);
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-legacy-ambiguous", "first", undefined, {
      turnId: "turn-legacy-first",
    });
    client.sendMessage("chat-legacy-ambiguous", "second", undefined, {
      turnId: "turn-legacy-second",
    });
    handler.mockClear();

    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-legacy-ambiguous",
      status: "idle",
    });

    expect(client.hasUnsettledRun("chat-legacy-ambiguous")).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not correlate a legacy scope error to an already accepted turn", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
    client.onError((error) => errors.push(error));
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-legacy-scope", "question", undefined, {
      turnId: "turn-already-accepted",
    });
    lastSocket().fakeMessage({
      event: "message_accepted",
      chat_id: "chat-legacy-scope",
      turn_id: "turn-already-accepted",
    });

    lastSocket().fakeMessage({
      event: "error",
      chat_id: "chat-legacy-scope",
      detail: "workspace_scope_rejected",
      reason: "chat_running",
    });

    expect(client.hasUnsettledRun("chat-legacy-scope")).toBe(true);
    expect(errors).toEqual([{
      kind: "workspace_scope_rejected",
      reason: "chat_running",
      chatId: "chat-legacy-scope",
      turnId: undefined,
    }]);
  });

  it("does not correlate a scope-control rejection to a preceding unacknowledged message", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-scope-control", "question", undefined, {
      turnId: "turn-before-scope-control",
    });
    client.setWorkspaceScope("chat-scope-control", {
      project_path: "/tmp/project",
      project_name: "project",
      access_mode: "restricted",
    });

    lastSocket().fakeMessage({
      event: "error",
      chat_id: "chat-scope-control",
      detail: "workspace_scope_rejected",
      reason: "chat_running",
    });

    expect(client.hasUnsettledRun("chat-scope-control")).toBe(true);
  });

  it("sends an acknowledged archive command for the selected session keys", async () => {
    const client = new NanobotClient({
      url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    const keys = ["websocket:a", "websocket:b"];
    const pending = client.archiveSessions(keys, true);
    const request = JSON.parse(lastSocket().sent[0]);
    expect(request).toEqual({ type: "webui_request", request_id: expect.any(String),
      action: "sessions.archive", payload: { keys, archived: true } });
    lastSocket().fakeMessage({ event: "webui_response", request_id: request.request_id, ok: true, result: { ok: true } });
    await expect(pending).resolves.toEqual({ ok: true });
  });

  it("sends large sidebar state as a correlated request and delivers its broadcast", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const sessionOrder = Array.from(
      { length: 160 },
      (_, index) => `websocket:${index.toString().padStart(4, "0")}-${"x".repeat(48)}`,
    );
    const state: SidebarStatePayload = {
      schema_version: 1,
      pinned_keys: [],
      session_order: sessionOrder,
      title_overrides: {},
      project_name_overrides: {},
      tags_by_key: {},
      collapsed_groups: {},
      workbench: { version: 1, tabs: {
        "tab:websocket:a": { explicit: true, title: "Research", paneKeys: ["websocket:a", "websocket:b"],
          layoutPaneKeys: ["websocket:a", "websocket:b"], splitRatios: [0.5, 0.5], layout: "columns" },
      } },
      view: {
        density: "comfortable",
        show_archived: false,
        sort: "manual",
      },
      updated_at: null,
    };

    const handler = vi.fn();
    client.onSidebarStateUpdate(handler);
    client.connect();
    lastSocket().fakeOpen();
    const pending = client.setSidebarState(state);

    const [serialized] = lastSocket().sent;
    expect(new TextEncoder().encode(serialized).byteLength).toBeGreaterThan(8_192);
    const request = JSON.parse(serialized) as {
      type: string;
      request_id: string;
      action: string;
      payload: { state: SidebarStatePayload };
    };
    expect(request).toEqual({
      type: "webui_request",
      request_id: expect.any(String),
      action: "sidebar.update",
      payload: { state },
    });
    lastSocket().fakeMessage({
      event: "webui_response",
      request_id: request.request_id,
      ok: true,
      result: state,
    });
    await expect(pending).resolves.toEqual(state);
    const broadcast = { ...state, updated_at: "2026-08-11T08:00:00Z" };
    lastSocket().fakeMessage({ event: "sidebar_state_updated", state: broadcast });
    expect(handler).toHaveBeenCalledWith(broadcast);
  });

  it("does not correlate a new-chat scope rejection to an unrelated sent turn", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-unrelated-scope", "question", undefined, {
      turnId: "turn-unrelated-scope",
    });
    const pendingChat = client.newChat(5_000, {
      project_path: "/missing",
      project_name: "missing",
      access_mode: "restricted",
    });

    lastSocket().fakeMessage({
      event: "error",
      detail: "workspace_scope_rejected",
      reason: "project_path must be an existing directory",
      request_id: lastRequestId(),
    });

    await expect(pendingChat).rejects.toThrow("workspace_scope_rejected");
    expect(client.hasUnsettledRun("chat-unrelated-scope")).toBe(true);
  });

  it("rejects a correlated system command instead of leaving it pending", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    const pending = client.sendSystemCommand("chat-system-reject", "/model invalid");
    const sent = JSON.parse(lastSocket().sent.at(-1) ?? "{}") as { turn_id?: string };
    expect(sent.turn_id).toMatch(/^webui-system:/);

    lastSocket().fakeMessage({
      event: "error",
      chat_id: "chat-system-reject",
      turn_id: sent.turn_id,
      detail: "message_rejected",
      reason: "invalid_command",
    });

    await expect(pending).rejects.toThrow("message_rejected:invalid_command");
  });

  it.each(["progress", "tool_hint", "reasoning"] as const)(
    "delivers a delayed %s message after completion without reopening the turn",
    (kind) => {
      const client = new NanobotClient({
        url: "ws://test", reconnect: false,
        socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
      });
      const handler = vi.fn();
      client.onChat("chat-late", handler);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-late", turn_id: "turn-late",
        status: "running", started_at: 123,
      });
      expect(client.getRunState("chat-late").startedAt).toBe(123);
      socket.fakeMessage({ event: "turn_end", chat_id: "chat-late", turn_id: "turn-late" });
      const message = {
        event: "message", chat_id: "chat-late", turn_id: "turn-late", kind, text: "Late detail",
      };
      socket.fakeMessage(message);

      expect(handler).toHaveBeenLastCalledWith(message);
      expect(client.isRunCompleted("chat-late", "turn-late")).toBe(true);
      expect(client.getRunState("chat-late").startedAt).toBeNull();
      expect(client.hasUnsettledRun("chat-late")).toBe(false);
      client.close();
    },
  );

  it("settles running status without a start timestamp", () => {
    const client = new NanobotClient({
      url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    client.sendMessage("chat-legacy", "task", undefined, { turnId: "turn-legacy" });
    expect(client.hasUnsettledRun("chat-legacy")).toBe(true);
    const completed = vi.fn();
    client.onRunCompletion(completed);
    socket.fakeMessage({
      event: "goal_status", chat_id: "chat-legacy", turn_id: "turn-legacy", status: "running",
    });

    expect(completed).toHaveBeenCalledWith("chat-legacy");
    expect(client.isRunCompleted("chat-legacy", "turn-legacy")).toBe(true);
    expect(client.hasUnsettledRun("chat-legacy")).toBe(false);
    expect(client.getRunTurnId("chat-legacy")).toBe("turn-legacy");
    client.close();
  });

  it("ignores a delayed idle event from an older turn after a new run starts", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const chatHandler = vi.fn();
    const runHandler = vi.fn();
    client.onChat("chat-delayed-idle", chatHandler);
    client.onRunStatus(runHandler);
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-delayed-idle",
      status: "running",
      started_at: 1_000,
      turn_id: "turn-old",
    });
    client.sendMessage("chat-delayed-idle", "next question", undefined, {
      turnId: "turn-new",
    });
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-delayed-idle",
      status: "running",
      started_at: 2_000,
      turn_id: "turn-new",
    });
    chatHandler.mockClear();
    runHandler.mockClear();

    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-delayed-idle",
      status: "idle",
      turn_id: "turn-old",
    });

    expect(client.getRunState("chat-delayed-idle").startedAt).toBe(2_000);
    expect(runHandler).not.toHaveBeenCalled();
    expect(chatHandler).not.toHaveBeenCalled();
  });

  it("accepts a completed snapshot that represents a delayed running frame", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    const requestGeneration = client.getRunGeneration("chat-delayed-run");

    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-delayed-run",
      status: "running",
      started_at: 12_345,
      turn_id: "turn-complete",
    });

    expect(
      client.reconcileCanonicalCompletion(
        "chat-delayed-run",
        requestGeneration,
        ["turn-complete"],
      ),
    ).toBe(true);
    expect(client.getRunState("chat-delayed-run").startedAt).toBeNull();
  });

  it("preflights canonical completion without fencing or settling the turn", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const chatHandler = vi.fn();
    client.onChat("chat-preflight", chatHandler);
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-preflight", "question", undefined, {
      turnId: "turn-preflight",
    });
    const requestGeneration = client.getRunGeneration("chat-preflight");

    expect(
      client.canReconcileCanonicalCompletion(
        "chat-preflight",
        requestGeneration,
        ["turn-preflight"],
      ),
    ).toBe(true);
    expect(
      client.canReconcileCanonicalCompletion("chat-preflight", requestGeneration, []),
    ).toBe(false);

    lastSocket().fakeMessage({
      event: "delta",
      chat_id: "chat-preflight",
      turn_id: "turn-preflight",
      text: "still live",
    });
    expect(chatHandler).toHaveBeenCalledWith(
      expect.objectContaining({ event: "delta", text: "still live" }),
    );
  });

  it("bounds fragment lifecycle tombstones without pruning buffered content or releasing the latest owner", () => {
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();
    socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "current", status: "running", started_at: 100 });
    const buffered = { event: "delta", chat_id: "chat", turn_id: "current", text: "Unconsumed live content" };
    const oldContent = { event: "message", chat_id: "chat", turn_id: "history-0", text: "Unconsumed older content" };
    socket.fakeMessage(buffered);
    socket.fakeMessage(oldContent);
    client.settleCompletedRunLifecycle("chat", ["current"]);
    const history = Array.from({ length: 300 }, (_, index) => `history-${index}`);
    client.settleCompletedRunLifecycle("chat", history);

    expect(history.filter((id) => client.isRunCompleted("chat", id))).toHaveLength(255);
    expect(client.isRunCompleted("chat", "history-0")).toBe(false);
    expect(client.isRunCompleted("chat", "history-299")).toBe(true);
    expect(client.isRunCompleted("chat", "current")).toBe(true);
    const settled = client.getRunState("chat");
    const late = { event: "delta", chat_id: "chat", turn_id: "current", text: "Late live content" };
    const streamEnd = { event: "stream_end", chat_id: "chat", turn_id: "current", stream_id: "wire" };
    socket.fakeMessage(late);
    socket.fakeMessage(streamEnd);
    socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "current", status: "running", started_at: 999 });
    expect(client.getRunState("chat")).toEqual(settled);
    expect(settled).toMatchObject({ active: false, unsettled: false, latestTurnId: "current", startedAt: null });
    const replay = vi.fn();
    client.onTranscript("chat", replay);
    for (const content of [buffered, oldContent, late, streamEnd]) expect(replay).toHaveBeenCalledWith(content);
    expect(replay).not.toHaveBeenCalledWith(expect.objectContaining({ event: "goal_status" }));
    client.close();
  });

  it("clears the run cache and fences delayed frames after canonical completion", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const chatHandler = vi.fn();
    const runHandler = vi.fn();
    client.onChat("chat-canonical", chatHandler);
    client.onRunStatus(runHandler);
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-canonical",
      status: "running",
      started_at: 12_345,
      turn_id: "turn-canonical",
    });
    const requestGeneration = client.getRunGeneration("chat-canonical");

    expect(
      client.reconcileCanonicalCompletion(
        "chat-canonical",
        requestGeneration,
        ["turn-canonical"],
      ),
    ).toBe(true);
    expect(client.getRunState("chat-canonical").startedAt).toBeNull();
    expect(runHandler).toHaveBeenLastCalledWith("chat-canonical", expect.objectContaining({ active: false, startedAt: null }));
    const deliveredBeforeLateFrames = chatHandler.mock.calls.length;

    lastSocket().fakeMessage({
      event: "delta",
      chat_id: "chat-canonical",
      text: " delayed",
      turn_id: "turn-canonical",
    });
    lastSocket().fakeMessage({
      event: "turn_end",
      chat_id: "chat-canonical",
      turn_id: "turn-canonical",
    });
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-canonical",
      status: "idle",
      turn_id: "turn-canonical",
    });

    expect(chatHandler).toHaveBeenCalledTimes(deliveredBeforeLateFrames);
    expect(client.getRunState("chat-canonical").startedAt).toBeNull();
    const otherChat = vi.fn();
    client.onChat("other-chat", otherChat);
    const taskUpdate = {
      event: "subagent_task", chat_id: "chat-canonical",
      task: { task_id: "child", origin_turn_id: "turn-canonical", state: "done", revision: 4 },
    };
    lastSocket().fakeMessage(taskUpdate);
    expect(chatHandler).toHaveBeenLastCalledWith(taskUpdate);
    expect(chatHandler).toHaveBeenCalledTimes(deliveredBeforeLateFrames + 1);
    expect(otherChat).not.toHaveBeenCalled();
    expect(client.hasUnsettledRun("chat-canonical")).toBe(false);
    expect(client.getRunState("chat-canonical").startedAt).toBeNull();
  });

  it("notifies run status subscribers and replays running chats", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const handler = vi.fn();
    client.onRunStatus(handler);
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-status",
      status: "running",
      started_at: 12_345,
    });
    expect(handler).toHaveBeenCalledWith("chat-status", expect.objectContaining({ active: true, startedAt: 12_345 }));

    const lateHandler = vi.fn();
    client.onRunStatus(lateHandler);
    expect(lateHandler).toHaveBeenCalledWith("chat-status", expect.objectContaining({ active: true, startedAt: 12_345 }));

    lastSocket().fakeMessage({
      event: "goal_status",
      chat_id: "chat-status",
      status: "idle",
    });
    expect(handler).toHaveBeenCalledWith("chat-status", expect.objectContaining({ active: false, startedAt: null }));
    expect(lateHandler).toHaveBeenCalledWith("chat-status", expect.objectContaining({ active: false, startedAt: null }));
    const idleSubscriber = vi.fn();
    client.onRunStatus(idleSubscriber);
    expect(idleSubscriber).toHaveBeenCalledWith("chat-status", expect.objectContaining({ active: false, startedAt: null }));
  });

  it("records goal_state per chat_id without an onChat subscriber", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "goal_state",
      chat_id: "chat-goal-a",
      goal_state: { active: true, ui_summary: "Docs" },
    });
    lastSocket().fakeMessage({
      event: "goal_state",
      chat_id: "chat-goal-b",
      goal_state: { active: true, objective: "Ship API" },
    });
    expect(client.getGoalState("chat-goal-a")).toEqual({ active: true, ui_summary: "Docs" });
    expect(client.getGoalState("chat-goal-b")).toEqual({
      active: true,
      objective: "Ship API",
    });
    lastSocket().fakeMessage({
      event: "goal_state",
      chat_id: "chat-goal-a",
      goal_state: { active: false },
    });
    expect(client.getGoalState("chat-goal-a")).toEqual({ active: false });
  });

  it("records goal_state from turn_end payload when present", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "turn_end",
      chat_id: "chat-te",
      goal_state: { active: true, objective: "Long task" },
    });
    expect(client.getGoalState("chat-te")).toEqual({ active: true, objective: "Long task" });
  });

  it("buffers after unsubscribe until the chat is subscribed again", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const observer = vi.fn();
    client.onChat("chat-rejoin", observer);
    const h1 = vi.fn();
    const unsub = client.onTranscript("chat-rejoin", h1);
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({ event: "delta", chat_id: "chat-rejoin", text: "live" });
    expect(h1).toHaveBeenCalledTimes(1);
    unsub();
    lastSocket().fakeMessage({ event: "delta", chat_id: "chat-rejoin", text: "queued" });
    expect(h1).toHaveBeenCalledTimes(1);
    const h2 = vi.fn();
    const unsub2 = client.onTranscript("chat-rejoin", h2);
    expect(h2).toHaveBeenCalledTimes(1);
    expect(h2.mock.calls[0][0]).toMatchObject({ event: "delta", text: "queued" });
    unsub();
    lastSocket().fakeMessage({ event: "delta", chat_id: "chat-rejoin", text: "next" });
    expect(h2).toHaveBeenCalledTimes(2);
    unsub2();
    const h3 = vi.fn();
    client.onTranscript("chat-rejoin", h3);
    expect(h3).not.toHaveBeenCalled();
    expect(observer.mock.calls.map(([event]) => event.text)).toEqual(["live", "queued", "next"]);
  });

  it("dispatches runtime model updates globally", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const handler = vi.fn();
    client.onRuntimeModelUpdate(handler);
    client.connect();
    lastSocket().fakeOpen();

    lastSocket().fakeMessage({
      event: "runtime_model_updated",
      model_name: "openai/gpt-4.1",
      model_preset: "fast",
    });

    expect(handler).toHaveBeenCalledWith("openai/gpt-4.1", "fast");
  });

  it("dispatches turn model updates to the active chat", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const chatHandler = vi.fn();
    client.onChat("chat-a", chatHandler);
    client.connect();
    lastSocket().fakeOpen();

    lastSocket().fakeMessage({
      event: "turn_model_updated",
      chat_id: "chat-a",
      model_name: "deepseek/deepseek-chat",
      model_preset: "Deep Research",
      fallback: true,
      reauth_provider: "openai_codex",
    });

    expect(chatHandler).toHaveBeenCalledWith({
      event: "turn_model_updated",
      chat_id: "chat-a",
      model_name: "deepseek/deepseek-chat",
      model_preset: "Deep Research",
      fallback: true,
      reauth_provider: "openai_codex",
    });
  });

  it("distinguishes catalog changes from per-session metadata updates", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const globalHandler = vi.fn();
    const chatHandler = vi.fn();
    client.onSessionUpdate(globalHandler);
    client.onChat("chat-title", chatHandler);
    const changed = vi.fn();
    const unsubscribe = client.onSessionsChanged(changed);
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({ event: "sessions_changed" });
    unsubscribe();
    lastSocket().fakeMessage({ event: "sessions_changed" });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(globalHandler).not.toHaveBeenCalled();

    lastSocket().fakeMessage({
      event: "session_updated",
      chat_id: "chat-title",
      scope: "metadata",
      workspace_scope: {
        project_path: "/tmp/project",
        project_name: "project",
        access_mode: "restricted",
        restrict_to_workspace: true,
      },
    });

    expect(globalHandler).toHaveBeenCalledWith(
      "chat-title",
      "metadata",
      expect.objectContaining({ project_path: "/tmp/project" }),
    );
    expect(chatHandler).not.toHaveBeenCalled();
  });

  it("resolves newChat() via the server-assigned chat_id", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    const promise = client.newChat(1_000);
    expect(lastSocket().sent.map((value) => JSON.parse(value))).toContainEqual({ type: "new_chat", request_id: expect.any(String) });
    lastSocket().fakeMessage({ event: "attached", chat_id: "fresh-id", request_id: lastRequestId() });
    await expect(promise).resolves.toBe("fresh-id");
  });

  it("serializes workspace scope for new chats and messages", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const workspaceScope = {
      project_path: "/tmp/project",
      project_name: "project",
      access_mode: "full" as const,
      restrict_to_workspace: false,
    };
    client.connect();
    lastSocket().fakeOpen();

    const promise = client.newChat(1_000, workspaceScope);
    expect(lastSocket().sent.map((value) => JSON.parse(value))).toContainEqual({
      type: "new_chat", workspace_scope: workspaceScope, request_id: expect.any(String),
    });
    lastSocket().fakeMessage({ event: "attached", chat_id: "fresh-id", request_id: lastRequestId() });
    await expect(promise).resolves.toBe("fresh-id");

    client.sendMessage("fresh-id", "hello", undefined, { workspaceScope });
    expect(lastSocket().sent).toContain(
      JSON.stringify({
        type: "message",
        chat_id: "fresh-id",
        content: "hello",
        workspace_scope: workspaceScope,
        webui: true,
      }),
    );
  });

  it("sends transcription requests and resolves transcription results outside chat dispatch", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const handler = vi.fn();
    client.onChat("chat-a", handler);
    client.connect();
    lastSocket().fakeOpen();

    const promise = client.transcribeAudio("data:audio/webm;base64,AAAA", {
      durationMs: 1234,
      timeoutMs: 1_000,
    });
    const frame = JSON.parse(lastSocket().sent.at(-1) as string);
    expect(frame).toMatchObject({
      type: "transcribe_audio",
      data_url: "data:audio/webm;base64,AAAA",
      duration_ms: 1234,
    });
    expect(typeof frame.request_id).toBe("string");

    lastSocket().fakeMessage({
      event: "transcription_result",
      request_id: frame.request_id,
      text: "hello from voice",
    });
    await expect(promise).resolves.toBe("hello from voice");
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects pending transcription requests on server errors and socket close", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();

    const errored = client.transcribeAudio("data:audio/webm;base64,AAAA", { timeoutMs: 1_000 });
    const errorFrame = JSON.parse(lastSocket().sent.at(-1) as string);
    lastSocket().fakeMessage({
      event: "transcription_error",
      request_id: errorFrame.request_id,
      detail: "not_configured",
    });
    await expect(errored).rejects.toThrow("not_configured");

    const dropped = client.transcribeAudio("data:audio/webm;base64,BBBB", { timeoutMs: 1_000 });
    lastSocket().close();
    await expect(dropped).rejects.toThrow("socket closed");
  });

  it("queues sends while connecting and flushes on open", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    client.sendMessage("chat-x", "hello");
    expect(lastSocket().sent).toEqual([]);
    lastSocket().fakeOpen();
    // Attach is sent first because sendMessage adds to knownChats, which
    // handleOpen re-attaches; then the queued message follows.
    expect(lastSocket().sent).toContain(
      JSON.stringify({ type: "message", chat_id: "chat-x", content: "hello", webui: true }),
    );
  });

  it("includes an explicit turn id on outbound WebUI messages", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-x", "hello", undefined, { turnId: "turn-1" });
    expect(JSON.parse(lastSocket().sent.at(-1) as string)).toEqual({
      type: "message",
      chat_id: "chat-x",
      content: "hello",
      turn_id: "turn-1",
      webui: true,
    });
  });

  it("handles the silent system-command lifecycle without hiding concurrent events", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const chatHandler = vi.fn();
    client.onChat("chat-x", chatHandler);
    client.connect();
    lastSocket().fakeOpen();

    const pending = client.sendSystemCommand("chat-x", "  /model fast  ", { timeoutMs: 1_000 });
    const frame = JSON.parse(lastSocket().sent.at(-1) as string);
    expect(frame).toMatchObject({
      type: "message",
      chat_id: "chat-x",
      content: "/model fast",
      webui: true,
    });
    expect(frame.turn_id).toMatch(/^webui-system:/);

    lastSocket().fakeMessage({
      event: "message",
      chat_id: "chat-x",
      text: "normal reply",
      turn_id: "normal-turn",
    });
    lastSocket().fakeMessage({
      event: "message",
      chat_id: "chat-x",
      text: "Switched model preset to fast.",
      turn_id: frame.turn_id,
    });

    await expect(pending).resolves.toMatchObject({ text: "Switched model preset to fast.", turn_id: frame.turn_id });
    expect(chatHandler).toHaveBeenCalledTimes(1);
    expect(chatHandler).toHaveBeenCalledWith(expect.objectContaining({
      text: "normal reply",
      turn_id: "normal-turn",
    }));
    const interrupted = client.sendSystemCommand("chat-x", "/model fast", { timeoutMs: 1_000 });
    lastSocket().close();
    await expect(interrupted).rejects.toThrow("socket closed");
  });

  it("sends selected assistant text as separate quoted context", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();

    client.sendMessage("chat-x", "What does this mean?", undefined, {
      quotedContext: "  selected answer excerpt  ",
    });

    expect(JSON.parse(lastSocket().sent.at(-1) as string)).toEqual({
      type: "message",
      chat_id: "chat-x",
      content: "What does this mean?",
      quoted_context: "selected answer excerpt",
      webui: true,
    });
  });

  it("sends automation intent separately from the user's text", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();

    client.sendMessage("chat-x", "每天八点提醒我喝水", undefined, {
      intent: "create_automation",
    });
    expect(JSON.parse(lastSocket().sent.at(-1) as string)).toEqual({
      type: "message",
      chat_id: "chat-x",
      content: "每天八点提醒我喝水",
      intent: "create_automation",
      webui: true,
    });

    client.sendMessage("chat-x", "Thanks");
    expect(JSON.parse(lastSocket().sent.at(-1) as string)).not.toHaveProperty("intent");
  });

  it("includes CLI app attachments in outbound messages", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();

    client.sendMessage(
      "chat-cli",
      "@drawio please make this diagram",
      undefined,
      {
        cliApps: [{
          name: "drawio",
          display_name: "Draw.io",
          category: "diagrams",
          entry_point: "cli-anything-drawio",
          logo_url: null,
          brand_color: "#F08705",
        }],
      },
    );

    expect(lastSocket().sent).toContain(
      JSON.stringify({
        type: "message",
        chat_id: "chat-cli",
        content: "@drawio please make this diagram",
        cli_apps: [{
          name: "drawio",
          display_name: "Draw.io",
          category: "diagrams",
          entry_point: "cli-anything-drawio",
          logo_url: null,
          brand_color: "#F08705",
        }],
        webui: true,
      }),
    );
  });

  it("includes MCP preset attachments in outbound messages", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();

    client.sendMessage(
      "chat-mcp",
      "@browserbase check this page",
      undefined,
      {
        mcpPresets: [{
          name: "browserbase",
          display_name: "Browserbase",
          category: "browser",
          transport: "streamableHttp",
          status: "configured",
          configured: true,
          logo_url: "https://example.invalid/browserbase.svg",
          brand_color: "#111827",
        }],
      },
    );

    expect(lastSocket().sent).toContain(
      JSON.stringify({
        type: "message",
        chat_id: "chat-mcp",
        content: "@browserbase check this page",
        mcp_presets: [{
          name: "browserbase",
          display_name: "Browserbase",
          category: "browser",
          transport: "streamableHttp",
          status: "configured",
          configured: true,
          logo_url: "https://example.invalid/browserbase.svg",
          brand_color: "#111827",
        }],
        webui: true,
      }),
    );
  });

  it("includes session mentions in outbound messages", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();

    client.sendMessage("chat-current", "Use @pricing", undefined, {
      sessionMentions: [{
        name: "pricing",
        session_key: "websocket:pricing",
        title: "Pricing",
      }],
    });

    expect(lastSocket().sent).toContain(JSON.stringify({
      type: "message",
      chat_id: "chat-current",
      content: "Use @pricing",
      session_mentions: [{
        name: "pricing",
        session_key: "websocket:pricing",
        title: "Pricing",
      }],
      webui: true,
    }));
  });

  it("re-attaches known chats after a reconnect", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: true,
      maxBackoffMs: 10,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.onChat("chat-z", () => {});
    client.connect();
    lastSocket().fakeOpen();
    expect(lastSocket().sent).toContain(
      JSON.stringify({ type: "attach", chat_id: "chat-z" }),
    );
    lastSocket().close();
    await vi.advanceTimersByTimeAsync(20);
    const reconnected = lastSocket();
    expect(reconnected).not.toBe(FakeSocket.instances[0]);
    reconnected.fakeOpen();
    expect(reconnected.sent).toContain(
      JSON.stringify({ type: "attach", chat_id: "chat-z" }),
    );
  });

  it("reports status transitions through onStatus", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const seen: string[] = [];
    client.onStatus((s) => seen.push(s));
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().close();
    expect(seen).toEqual(["idle", "connecting", "open", "closed"]);
  });

  it("does not schedule a reconnect when close() is called explicitly", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: true,
      maxBackoffMs: 10,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const seen: string[] = [];
    client.onStatus((s) => seen.push(s));
    client.connect();
    lastSocket().fakeOpen();
    client.close();
    await vi.advanceTimersByTimeAsync(200);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(seen).not.toContain("reconnecting");
    expect(seen.at(-1)).toBe("closed");
  });

  it("passes media through into the message envelope", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-x", "look", [
      { reference: "uploaded-shot", name: "shot.png" },
    ]);
    const lastFrame = JSON.parse(lastSocket().sent.at(-1) as string);
    expect(lastFrame).toEqual({
      type: "message",
      chat_id: "chat-x",
      content: "look",
      media: [{ reference: "uploaded-shot", name: "shot.png" }],
      webui: true,
    });
  });

  it("omits media from the envelope when no images are attached", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    client.sendMessage("chat-x", "hello");
    const lastFrame = JSON.parse(lastSocket().sent.at(-1) as string);
    expect(lastFrame).not.toHaveProperty("media");
    expect(lastFrame).toEqual({
      type: "message",
      chat_id: "chat-x",
      content: "hello",
      webui: true,
    });
  });

  it("emits a message_too_big error when the socket closes with code 1009", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const errors: Array<{ kind: string }> = [];
    client.onError((e) => errors.push(e));
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeCloseWithCode(1009);
    expect(errors).toEqual([{ kind: "message_too_big" }]);
  });

  it("emits workspace scope rejection errors from server frames", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const errors: Array<{ kind: string; reason?: string; chatId?: string }> = [];
    client.onError((e) => errors.push(e));
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeMessage({
      event: "error",
      chat_id: "chat-a",
      detail: "workspace_scope_rejected",
      reason: "chat_running",
    });
    expect(errors).toEqual([
      {
        kind: "workspace_scope_rejected",
        reason: "chat_running",
        chatId: "chat-a",
      },
    ]);
  });

  it("rejects pending new chats when workspace scope is rejected", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.connect();
    lastSocket().fakeOpen();
    const pending = client.newChat(5_000, {
      project_path: "/missing",
      project_name: "missing",
      access_mode: "restricted",
    });
    lastSocket().fakeMessage({
      event: "error",
      detail: "workspace_scope_rejected",
      reason: "project_path must be an existing directory",
      request_id: lastRequestId(),
    });
    await expect(pending).rejects.toThrow("workspace_scope_rejected:project_path must be an existing directory");
  });

  it("isolates throwing error handlers so reconnect bookkeeping still runs", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: true,
      maxBackoffMs: 5,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    client.onError(() => {
      throw new Error("subscriber blew up");
    });
    const seenStatuses: string[] = [];
    client.onStatus((s) => seenStatuses.push(s));
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().fakeCloseWithCode(1009);
    expect(seenStatuses).toContain("reconnecting");
    await vi.advanceTimersByTimeAsync(20);
    expect(FakeSocket.instances.length).toBeGreaterThan(1);
  });

  it("does not emit a stream error on a vanilla socket close", () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const errors: Array<{ kind: string }> = [];
    client.onError((e) => errors.push(e));
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().close();
    expect(errors).toEqual([]);
  });

  it("surfaces 'reconnecting' only on an unexpected drop", async () => {
    const client = new NanobotClient({
      url: "ws://test",
      reconnect: true,
      maxBackoffMs: 5,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    const seen: string[] = [];
    client.onStatus((s) => seen.push(s));
    client.connect();
    lastSocket().fakeOpen();
    lastSocket().close();
    await vi.advanceTimersByTimeAsync(50);
    expect(seen).toContain("reconnecting");
    expect(FakeSocket.instances.length).toBeGreaterThan(1);
  });
});


describe("binary attachment transport", () => {
  it("keeps a progressing HTTP upload alive beyond the old 65-second limit", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), milliseconds);
      return controller.signal;
    });
    vi.stubGlobal("fetch", vi.fn().mockImplementation((_url, request: RequestInit) => new Promise((resolve, reject) => {
      request.signal?.addEventListener("abort", () => reject(new Error("Upload timed out")));
      setTimeout(() => resolve(Response.json({ reference: "slow-ref" }, { status: 201 })), 80_000);
    })));
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    try {
      client.connect();
      const socket = lastSocket(); socket.fakeOpen();
      socket.fakeMessage({ event: "ready", chat_id: "chat", client_id: "test",
        upload: { path: "/api/attachments", token: "cap" } });
      const delivery = client.sendAttachments("chat", "look", [
        { data_url: "data:text/plain;base64,eA==", name: "note.txt" },
      ], { turnId: "slow-upload" });
      expect(client.getRunState("chat")).toMatchObject({ active: true, startedAt: null });
      await vi.advanceTimersByTimeAsync(80_000);
      expect(socket.sent.some((frame) => frame.includes("slow-ref"))).toBe(true);
      socket.fakeMessage({ event: "message_accepted", chat_id: "chat", turn_id: "slow-upload" });
      await delivery;
    } finally {
      client.close(); vi.unstubAllGlobals(); timeout.mockRestore();
    }
  });

  it("rejects an oversized message envelope without waiting for an ACK and retains the draft", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ reference: "ref" }, { status: 201 })));
    const client = new NanobotClient({ url: "ws://test", reconnect: false, maxFrameBytes: 256,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    try {
      client.connect();
      const socket = lastSocket(); socket.fakeOpen();
      socket.fakeMessage({ event: "ready", chat_id: "chat", client_id: "test",
        upload: { path: "/api/attachments", token: "cap" } });
      const draft = [{ data_url: "data:text/plain;base64,eA==", name: "note.txt" }];
      await expect(client.sendAttachments("chat", "x".repeat(400), draft)).rejects.toThrow("frame limit");
      expect(socket.sent.filter((value) => JSON.parse(value).type === "message")).toHaveLength(0);
      expect(draft[0].data_url).toBe("data:text/plain;base64,eA==");
    } finally { client.close(); vi.unstubAllGlobals(); }
  });

  it("uploads >1 MiB as HTTP bytes and waits for a small WS reference ACK", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ reference: "opaque-ref" }, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new NanobotClient({ url: "ws://test", reconnect: false, maxFrameBytes: 1024 * 1024,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    try {
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      socket.fakeMessage({ event: "ready", chat_id: "chat", client_id: "test",
        upload: { path: "/api/attachments", token: "upload-capability" } });
      const raw = "x".repeat(1_089_490);
      let accepted = false;
      const delivery = client.sendAttachments("chat", "look", [
        { data_url: `data:image/png;base64,${btoa(raw)}`, name: "paste.png" },
      ], { turnId: "large-image" }).then(() => { accepted = true; });
      await vi.waitFor(() => expect(socket.sent.some((frame) => frame.includes("opaque-ref"))).toBe(true));
      expect(accepted).toBe(false);
      const [, request] = fetchMock.mock.calls[0];
      expect(request.method).toBe("POST");
      expect(request.headers.Authorization).toBe("Bearer upload-capability");
      expect(request.redirect).toBe("error");
      expect(request.credentials).toBe("same-origin");
      expect(await request.body.text()).toBe(raw);
      const frame = socket.sent.find((value) => value.includes("opaque-ref"))!;
      expect(frame.length).toBeLessThan(1024);
      expect(frame).not.toContain("data_url");
      socket.fakeMessage({ event: "message_accepted", chat_id: "chat", turn_id: "large-image" });
      await delivery;
      expect(accepted).toBe(true);
    } finally { client.close(); vi.unstubAllGlobals(); }
  });

  it("does not send a message after HTTP rejection or a connection change", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("denied", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket });
    try {
      client.connect();
      const socket = lastSocket(); socket.fakeOpen();
      socket.fakeMessage({ event: "ready", chat_id: "chat", client_id: "test",
        upload: { path: "/api/attachments", token: "cap" } });
      const draft = [{ data_url: "data:text/plain;base64,eA==", name: "note.txt" }];
      await expect(client.sendAttachments("chat", "look", draft)).rejects.toThrow("401");
      expect(client.getRunState("chat").active).toBe(false);
      expect(socket.sent.filter((frame) => JSON.parse(frame).type === "message")).toHaveLength(0);
      expect(draft[0].data_url).toBe("data:text/plain;base64,eA==");
      fetchMock.mockImplementation(async () => {
        socket.fakeCloseWithCode(1009);
        return Response.json({ reference: "old-connection-ref" });
      });
      await expect(client.sendAttachments("chat", "look", draft)).rejects.toThrow("Connection changed");
      expect(client.getRunState("chat").active).toBe(false);
      expect(socket.sent.filter((frame) => JSON.parse(frame).type === "message")).toHaveLength(0);
    } finally { client.close(); vi.unstubAllGlobals(); }
  });
});
