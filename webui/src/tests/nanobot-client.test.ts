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

function createClient(
  options: Omit<ConstructorParameters<typeof NanobotClient>[0], "url" | "socketFactory"> & {
    url?: string;
    socketFactory?: ConstructorParameters<typeof NanobotClient>[0]["socketFactory"];
  } = {},
) {
  return new NanobotClient({
    url: "ws://test",
    reconnect: false,
    socketFactory: (url) => new FakeSocket(url) as unknown as WebSocket,
    ...options,
  });
}

function openClient(options?: Parameters<typeof createClient>[0]) {
  const client = createClient(options);
  client.connect();
  const socket = lastSocket();
  socket.fakeOpen();
  return { client, socket };
}

function resetScenario() {
  for (const socket of FakeSocket.instances) {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
  }
  FakeSocket.instances = [];
  Reflect.deleteProperty(window, "nanobotHost");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.useFakeTimers();
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});

afterEach(() => {
  Reflect.deleteProperty(window, "nanobotHost");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("NanobotClient", () => {
  it("serializes outbound message options, locale, attachments, and optional fields", async () => {
    for (const modelOptions of [
      { reasoning_effort: "high", codex_fast_mode: true },
      { reasoning_effort: null, codex_fast_mode: false },
      { reasoning_effort: null, codex_fast_mode: null },
    ]) {
      const { client, socket } = openClient();
      client.sendMessage("chat", "normal message", undefined, { modelOptions });
      expect(JSON.parse(socket.sent.at(-1)!), `modelOptions=${JSON.stringify(modelOptions)}`)
        .toMatchObject({ type: "message", model_options: modelOptions });
      client.sendMessage("chat", "keep saved options");
      expect(JSON.parse(socket.sent.at(-1)!)).not.toHaveProperty("model_options");
      client.close();
      resetScenario();
    }

    // Explicit turn_id, quotedContext, intent, CLI apps, MCP presets, session mentions, and media.
    {
      const { client, socket } = openClient();
      client.sendMessage("chat-x", "hello");
      const plainFrame = JSON.parse(socket.sent.at(-1)!);
      expect(plainFrame).not.toHaveProperty("media");
      expect(plainFrame).toEqual({ type: "message", chat_id: "chat-x", content: "hello", webui: true });

      client.sendMessage("chat-x", "hello", undefined, { turnId: "turn-1" });
      expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
        type: "message", chat_id: "chat-x", content: "hello", turn_id: "turn-1", webui: true,
      });

      client.sendMessage("chat-x", "What does this mean?", undefined, {
        quotedContext: "  selected answer excerpt  ",
      });
      expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
        type: "message",
        chat_id: "chat-x",
        content: "What does this mean?",
        quoted_context: "selected answer excerpt",
        webui: true,
      });

      client.sendMessage("chat-x", "每天八点提醒我喝水", undefined, { intent: "create_automation" });
      expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
        type: "message",
        chat_id: "chat-x",
        content: "每天八点提醒我喝水",
        intent: "create_automation",
        webui: true,
      });
      client.sendMessage("chat-x", "Thanks");
      expect(JSON.parse(socket.sent.at(-1)!)).not.toHaveProperty("intent");

      const cliApp = {
        name: "drawio",
        display_name: "Draw.io",
        category: "diagrams",
        entry_point: "cli-anything-drawio",
        logo_url: null,
        brand_color: "#F08705",
      };
      client.sendMessage("chat-cli", "@drawio please make this diagram", undefined, { cliApps: [cliApp] });
      expect(socket.sent).toContain(JSON.stringify({
        type: "message",
        chat_id: "chat-cli",
        content: "@drawio please make this diagram",
        cli_apps: [cliApp],
        webui: true,
      }));

      const mcpPreset = {
        name: "browserbase",
        display_name: "Browserbase",
        category: "browser",
        transport: "streamableHttp",
        status: "configured",
        configured: true,
        logo_url: "https://example.invalid/browserbase.svg",
        brand_color: "#111827",
      };
      client.sendMessage("chat-mcp", "@browserbase check this page", undefined, { mcpPresets: [mcpPreset] });
      expect(socket.sent).toContain(JSON.stringify({
        type: "message",
        chat_id: "chat-mcp",
        content: "@browserbase check this page",
        mcp_presets: [mcpPreset],
        webui: true,
      }));

      const mention = { name: "pricing", session_key: "websocket:pricing", title: "Pricing" };
      client.sendMessage("chat-current", "Use @pricing", undefined, { sessionMentions: [mention] });
      expect(socket.sent).toContain(JSON.stringify({
        type: "message",
        chat_id: "chat-current",
        content: "Use @pricing",
        session_mentions: [mention],
        webui: true,
      }));

      client.sendMessage("chat-x", "look", [{ reference: "uploaded-shot", name: "shot.png" }]);
      expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
        type: "message",
        chat_id: "chat-x",
        content: "look",
        media: [{ reference: "uploaded-shot", name: "shot.png" }],
        webui: true,
      });
      client.close();
      resetScenario();
    }

    // Omits model options for Temporary Chats and shell commands.
    {
      const { client, socket } = openClient();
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
      resetScenario();
    }

    // Sends current language with each slash command on the same connection.
    {
      const original = currentLocale();
      const { client, socket } = openClient();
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
    }
  });

  it("manages preferenceScope, runtime URL/factory swaps, and native host socket bridge", async () => {
    {
      const client = new NanobotClient({ url: "ws://host/ws?token=secret", reconnect: false });
      expect(client.preferenceScope).toBe("ws://host/ws");
      client.updateUrl("ws://host/ws?token=refreshed");
      expect(client.preferenceScope).toBe("ws://host/ws");
      client.updateUrl("nanobot-host://other-host/events?token=secret");
      expect(client.preferenceScope).toBe("nanobot-host://other-host/events");
      resetScenario();
    }

    {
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
      client.close();
      resetScenario();
    }

    {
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
      const client = new NanobotClient({ url: "nanobot-host://engine/", reconnect: false });
      const status = vi.fn();
      client.onStatus(status);

      client.connect();
      await Promise.resolve();
      socketEvents.handler?.({ id: "host-socket-1", type: "open" });

      expect(openSocket).toHaveBeenCalledWith("nanobot-host://engine/");
      expect(status).toHaveBeenLastCalledWith("open");
      client.close();
    }
  });

  it.each(["closing", "write failed", "retry"])("never delivers an old stop to the next connection (%s)", async failure => {
    const { client, socket } = openClient({ reconnect: true, onReauth: async () => "ws://renewed" });
    if (failure !== "write failed") socket.readyState = FakeSocket.CLOSING;
    else vi.spyOn(socket, "send").mockImplementationOnce(() => { throw new Error("write failed"); });
    const sent = client.sendMessage("same", "/stop");
    if (failure === "retry") client.reconnectNow();
    else socket.close();
    client.sendMessage("same", "next");
    await vi.advanceTimersByTimeAsync(500);
    lastSocket().fakeOpen();
    const messages = lastSocket().sent.map(frame => JSON.parse(frame)).filter(frame => frame.type === "message");
    expect(messages.map(frame => frame.content)).toEqual(["next"]);
    expect(sent).toBe(false);
    client.close();
  });

  it("settles the old request when Retry replaces a closing socket before its close event", async () => {
    const { client, socket } = openClient({ reconnect: true });
    const rejected = vi.fn();
    const request = client.newChat().catch(rejected);
    socket.readyState = FakeSocket.CLOSING;
    client.reconnectNow();
    lastSocket().fakeOpen();
    socket.onclose?.();
    await Promise.resolve();
    expect(rejected).toHaveBeenCalledWith(new Error("socket closed"));
    await request;
    expect(client.status).toBe("open");
    client.close();
  });

  it.each(["events first", "open first", "close first"])("owns the native socket while waiting for its ID (%s)", async order => {
    let identify!: (id: string) => void;
    const closeSocket = vi.fn(async () => {});
    const unsubscribe = vi.fn();
    let emit!: (event: { id: string; type: string; data?: string }) => void;
    Object.defineProperty(window, "nanobotHost", { configurable: true, value: {
      openSocket: () => new Promise<string>(resolve => { identify = resolve; }),
      onSocketEvent: (handler: typeof emit) => { emit = handler; return unsubscribe; },
      closeSocket, sendSocket: vi.fn(async () => {}),
    } });
    const client = new NanobotClient({ url: "nanobot-host://engine/", reconnect: false });
    client.connect();
    const ready = { id: "ours", type: "message", data: JSON.stringify({ event: "ready", chat_id: "correct" }) };
    if (order === "close first") client.close();
    else emit({ id: "ours", type: "open" });
    if (order === "events first") emit(ready);
    emit({ id: "other", type: "message", data: JSON.stringify({ event: "ready", chat_id: "foreign" }) });
    identify("ours");
    await Promise.resolve();
    if (order === "open first") emit(ready);
    if (order !== "close first") {
      expect(client.status).toBe("open");
      expect(client.defaultChatId).toBe("correct");
      client.close();
    }
    expect(closeSocket).toHaveBeenCalledOnce();
    expect(closeSocket).toHaveBeenCalledWith("ours");
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(client.status).toBe("closed");
  });

  it("releases a failed native write and ignores the previous socket's late close", async () => {
    const closeSocket = vi.fn(async () => {});
    const sendSocket = vi.fn().mockRejectedValueOnce(new Error("pipe closed")).mockResolvedValue(undefined);
    let emit!: (event: { id: string; type: string }) => void;
    Object.defineProperty(window, "nanobotHost", { configurable: true, value: {
      openSocket: vi.fn().mockResolvedValueOnce("old").mockResolvedValueOnce("current"),
      onSocketEvent: (handler: typeof emit) => { emit = handler; return vi.fn(); },
      closeSocket, sendSocket,
    } });
    const client = new NanobotClient({ url: "nanobot-host://engine/" });
    client.connect();
    await Promise.resolve();
    emit({ id: "old", type: "open" });
    client.sendMessage("same", "/STOP@nanobot");
    await vi.advanceTimersByTimeAsync(500);
    expect(closeSocket).toHaveBeenCalledWith("old");
    emit({ id: "current", type: "open" });
    emit({ id: "old", type: "close" });
    expect(client.status).toBe("open");
    expect(sendSocket.mock.calls.map(([id, data]) => [id, JSON.parse(data).type])).toEqual([
      ["old", "message"], ["current", "attach"],
    ]);
    client.close();
  });

  it("reports connection status transitions, queues sends, suppresses reconnect on close, and re-attaches on drop", async () => {
    // Status transitions & vanilla close without stream errors.
    {
      const client = createClient();
      const seen: string[] = [];
      const errors: Array<{ kind: string }> = [];
      client.onStatus((s) => seen.push(s));
      client.onError((e) => errors.push(e));
      client.connect();
      lastSocket().fakeOpen();
      lastSocket().close();
      expect(seen).toEqual(["idle", "connecting", "open", "closed"]);
      expect(errors).toEqual([]);
      resetScenario();
    }

    // Queues sends while connecting and flushes on open.
    {
      const client = createClient();
      client.connect();
      client.sendMessage("chat-x", "hello");
      expect(lastSocket().sent).toEqual([]);
      lastSocket().fakeOpen();
      expect(lastSocket().sent).toContain(
        JSON.stringify({ type: "message", chat_id: "chat-x", content: "hello", webui: true }),
      );
      client.close();
      resetScenario();
    }

    // Explicit close() does not schedule reconnect.
    {
      const client = createClient({ reconnect: true, maxBackoffMs: 10 });
      const seen: string[] = [];
      client.onStatus((s) => seen.push(s));
      client.connect();
      lastSocket().fakeOpen();
      client.close();
      await vi.advanceTimersByTimeAsync(200);
      expect(FakeSocket.instances).toHaveLength(1);
      expect(seen).not.toContain("reconnecting");
      expect(seen.at(-1)).toBe("closed");
      resetScenario();
    }

    // Unexpected drop enters 'reconnecting' and re-attaches known chats after reconnect.
    {
      const client = createClient({ reconnect: true, maxBackoffMs: 10 });
      const seen: string[] = [];
      client.onStatus((s) => seen.push(s));
      client.onChat("chat-z", () => {});
      const unmount = client.onTranscript("mounted", () => {});
      client.connect();
      lastSocket().fakeOpen();
      const resume = JSON.stringify({ type: "attach", chat_id: "mounted", include_streams: true });
      expect(lastSocket().sent).toContain(resume);
      expect(lastSocket().sent).toContain(JSON.stringify({ type: "attach", chat_id: "chat-z" }));

      // Live observers and session list refreshes must not request the prefix again.
      client.onChat("mounted", () => {});
      client.attach("mounted");
      expect(lastSocket().sent.filter(frame => frame === resume)).toHaveLength(1);
      expect(lastSocket().sent).toContain(JSON.stringify({ type: "attach", chat_id: "mounted" }));
      unmount();
      client.onTranscript("mounted", () => {});
      expect(lastSocket().sent.filter(frame => frame === resume)).toHaveLength(2);
      const leaveChatZ = client.onTranscript("chat-z", () => {});
      leaveChatZ();
      lastSocket().close();
      await vi.advanceTimersByTimeAsync(50);
      expect(seen).toContain("reconnecting");
      const reconnected = lastSocket();
      expect(reconnected).not.toBe(FakeSocket.instances[0]);
      reconnected.fakeOpen();
      expect(reconnected.sent).toContain(JSON.stringify({ type: "attach", chat_id: "chat-z" }));
      expect(reconnected.sent.filter(frame => frame === resume)).toHaveLength(1);
      client.close();
    }
  });

  it("keeps unwritten messages in submit order without replaying a lost acknowledgement", async () => {
    const { client, socket } = openClient({ reconnect: true });
    client.sendMessage("a", "already written", undefined, { turnId: "uncertain" });
    socket.close();
    const apps = [{ name: "original" }];
    client.sendMessage("b", "first", undefined, { turnId: "one", cliApps: apps });
    apps[0].name = "edited";
    client.setWorkspaceScope("b", { project_path: "/work", access_mode: "restricted", restrict_to_workspace: true });
    client.onStatus(status => {
      if (status === "open") client.sendMessage("b", "second", undefined, { turnId: "two" });
    });
    await vi.advanceTimersByTimeAsync(500);
    const next = lastSocket();
    next.fakeOpen();
    expect(next.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type !== "attach")).toEqual([
      expect.objectContaining({ content: "first", cli_apps: [{ name: "original" }] }),
      expect.objectContaining({ type: "set_workspace_scope", chat_id: "b" }),
      expect.objectContaining({ content: "second" }),
    ]);
    expect(client.hasUnsettledRun("a")).toBe(true);
    next.fakeMessage({ event: "turn_end", chat_id: "a", turn_id: "uncertain" });
    expect(client.hasUnsettledRun("a")).toBe(false);
    expect(client.getRunState("b").latestTurnId).toBe("two");
    client.close();
  });

  it("does not retry input already acknowledged after a failed write or abandoned on close", async () => {
    const { client, socket } = openClient({ reconnect: true });
    vi.spyOn(socket, "send").mockImplementationOnce(() => { throw new Error("write failed"); });
    client.sendMessage("a", "accepted elsewhere", undefined, { turnId: "same" });
    socket.fakeMessage({ event: "message_accepted", chat_id: "a", turn_id: "same" });
    socket.close();
    client.sendMessage("b", "keep", undefined, { turnId: "same" });
    await vi.advanceTimersByTimeAsync(500);
    lastSocket().fakeOpen();
    const messages = () => lastSocket().sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === "message");
    expect(messages().map(frame => frame.content)).toEqual(["keep"]);
    lastSocket().close();
    client.sendMessage("b", "abandon", undefined, { turnId: "discard" });
    client.close();
    expect(client.sendMessage("b", "after close")).toBe(false);
    client.connect();
    lastSocket().fakeOpen();
    expect(messages()).toEqual([]);
    client.close();
  });

  it("notifies ready consumers across reconnects and suppresses reconnect if closed during pending reauth", async () => {
    {
      const client = createClient({ url: "ws://test?token=fixture-token", reconnect: true });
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
      resetScenario();
    }

    {
      let finishAuth!: (url: string) => void;
      const onReauth = vi.fn(() => new Promise<string>((resolve) => { finishAuth = resolve; }));
      const client = createClient({ reconnect: true, onReauth });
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
    }
  });

  it("isolates throwing error handlers so reconnect bookkeeping still runs", async () => {
    const client = createClient({ reconnect: true, maxBackoffMs: 5 });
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
    client.close();
  });

  it("correlates newChat, newTemporaryChat, and forkChat replies by request_id and serializes workspace scope", async () => {
    const chatRequests = [
      { type: "new_chat", start: (client: NanobotClient, timeout: number) => client.newChat(timeout) },
      { type: "new_temporary_chat", start: (client: NanobotClient, timeout: number) => client.newTemporaryChat(timeout) },
      { type: "fork_chat", start: (client: NanobotClient, timeout: number) => client.forkChat("source", 1, undefined, timeout) },
    ];

    for (const { type, start } of chatRequests) {
      const { client, socket } = openClient({ reconnect: true });
      socket.fakeMessage({ event: "ready", chat_id: "default", client_id: "webui" });
      const expired = expect(start(client, 100)).rejects.toThrow("outcome is unknown");
      const oldFrame = JSON.parse(socket.sent.at(-1)!);
      await vi.advanceTimersByTimeAsync(100);
      await expired;
      const resolved = vi.fn();
      const rejected = vi.fn();
      const creation = start(client, 1_000).then(resolved, rejected);
      const frame = JSON.parse(socket.sent.at(-1)!);
      expect(frame.request_id, type).not.toBe(oldFrame.request_id);
      const temporary = type === "new_temporary_chat";
      socket.fakeMessage({ event: "attached", chat_id: "old", temporary, request_id: oldFrame.request_id });
      socket.fakeMessage({ event: "error", detail: "workspace_scope_rejected", request_id: oldFrame.request_id });
      // Ordinary attachment responses do not complete a creation request.
      socket.fakeMessage({ event: "attached", chat_id: "unrelated", temporary });
      socket.fakeMessage({ event: "error", detail: "fork_chat_failed" });
      socket.fakeMessage({ event: "error", detail: "workspace_scope_rejected", chat_id: "another", turn_id: "turn" });
      socket.fakeMessage({ event: "error", detail: "invalid_sidebar_state" });
      await Promise.resolve();
      expect(resolved, type).not.toHaveBeenCalled();
      expect(rejected, type).not.toHaveBeenCalled();
      if (temporary) {
        expect(socket.sent.map((value) => JSON.parse(value))).toContainEqual({ type: "discard_temporary_chat", chat_id: "old" });
      }
      socket.fakeMessage({ event: "attached", chat_id: "fresh", temporary, request_id: frame.request_id });
      await creation;
      expect(resolved, type).toHaveBeenCalledWith("fresh");
      client.close();
      resetScenario();
    }

    // Plain newChat and workspace-scoped newChat + message serialization.
    {
      const { client, socket } = openClient();
      const plain = client.newChat(1_000);
      expect(socket.sent.map((value) => JSON.parse(value))).toContainEqual({
        type: "new_chat", request_id: expect.any(String),
      });
      socket.fakeMessage({ event: "attached", chat_id: "plain-id", request_id: lastRequestId(socket) });
      await expect(plain).resolves.toBe("plain-id");

      const workspaceScope = {
        project_path: "/tmp/project",
        project_name: "project",
        access_mode: "full" as const,
        restrict_to_workspace: false,
      };
      const scoped = client.newChat(1_000, workspaceScope);
      expect(socket.sent.map((value) => JSON.parse(value))).toContainEqual({
        type: "new_chat", workspace_scope: workspaceScope, request_id: expect.any(String),
      });
      socket.fakeMessage({ event: "attached", chat_id: "fresh-id", request_id: lastRequestId(socket) });
      await expect(scoped).resolves.toBe("fresh-id");

      client.sendMessage("fresh-id", "hello", undefined, { workspaceScope });
      expect(socket.sent).toContain(JSON.stringify({
        type: "message",
        chat_id: "fresh-id",
        content: "hello",
        workspace_scope: workspaceScope,
        webui: true,
      }));
      client.close();
      resetScenario();
    }

    // Workspace scope rejection rejects pending newChat without settling an unrelated sent turn.
    {
      const { client, socket } = openClient();
      client.sendMessage("chat-unrelated-scope", "question", undefined, {
        turnId: "turn-unrelated-scope",
      });
      const pendingChat = client.newChat(5_000, {
        project_path: "/missing",
        project_name: "missing",
        access_mode: "restricted",
      });
      socket.fakeMessage({
        event: "error",
        detail: "workspace_scope_rejected",
        reason: "project_path must be an existing directory",
        request_id: lastRequestId(socket),
      });
      await expect(pendingChat).rejects.toThrow("workspace_scope_rejected:project_path must be an existing directory");
      expect(client.hasUnsettledRun("chat-unrelated-scope")).toBe(true);
      client.close();
    }
  });

  it("handles chat creation across disconnects, reconnects, and socket replacement", async () => {
    // Expired queued creation is not sent after reconnect.
    {
      const { client } = openClient({ reconnect: true });
      lastSocket().close();
      const expired = expect(client.newChat(100)).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(100);
      await expired;
      await vi.advanceTimersByTimeAsync(400);
      const socket = lastSocket();
      socket.fakeOpen();
      expect(socket.sent.map((frame) => JSON.parse(frame).type)).not.toContain("new_chat");
      client.close();
      resetScenario();
    }

    // Reconnect attachment is not confused with fork creation.
    {
      const { client } = openClient({ reconnect: true });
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
      resetScenario();
    }

    // Sent chat request is not replayed after reauth reconnect; next request correlates cleanly.
    {
      const { client } = openClient({ reconnect: true, onReauth: async () => "ws://refreshed" });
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
      resetScenario();
    }

    // Queued creation settles on explicit close and ignores callbacks from replaced socket.
    {
      const client = createClient({ reconnect: true });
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
    }
  });

  it("manages temporary chat creation, attachment isolation, discard, and socket-drop cleanup", async () => {
    // Waits for temporary attachment, stays out of unsettled runs, and discards explicitly.
    {
      const { client, socket } = openClient();
      const creation = client.newTemporaryChat();
      expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
        type: "new_temporary_chat", request_id: expect.any(String),
      });
      let resolved = false;
      void creation.then(() => { resolved = true; });
      socket.fakeMessage({ event: "attached", chat_id: "ordinary-chat" });
      await Promise.resolve();
      expect(resolved).toBe(false);

      const chatId = "temp-server-id";
      socket.fakeMessage({
        event: "attached",
        chat_id: chatId,
        request_id: lastRequestId(socket),
        temporary: true,
      });
      await expect(creation).resolves.toBe(chatId);

      socket.sent = [];
      client.onChat(chatId, vi.fn());
      client.sendMessage(chatId, "hello", undefined, { turnId: "turn-1" });
      expect(client.getUnsettledRunChatIds()).toEqual([]);
      expect(socket.sent.map((raw) => JSON.parse(raw))).toEqual([{
        type: "message",
        chat_id: chatId,
        content: "hello",
        turn_id: "turn-1",
        webui: true,
      }]);

      client.discardTemporaryChat(chatId);
      expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
        type: "discard_temporary_chat",
        chat_id: chatId,
      });
      client.close();
      resetScenario();
    }

    // Forgets every temporary chat when the socket drops.
    {
      const { client } = openClient({ reconnect: true, maxBackoffMs: 1 });
      const firstHandler = vi.fn();
      const secondHandler = vi.fn();
      const firstCreation = client.newTemporaryChat();
      lastSocket().fakeMessage({
        event: "attached", chat_id: "temp-drop-a", request_id: lastRequestId(), temporary: true,
      });
      await firstCreation;
      const secondCreation = client.newTemporaryChat();
      lastSocket().fakeMessage({
        event: "attached", chat_id: "temp-drop-b", request_id: lastRequestId(), temporary: true,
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
      lastSocket().fakeMessage({ event: "message", chat_id: "temp-drop-a", text: "stale first chat" });
      lastSocket().fakeMessage({ event: "message", chat_id: "temp-drop-b", text: "stale second chat" });

      expect(lastSocket().sent).toEqual([]);
      expect(firstHandler).not.toHaveBeenCalled();
      expect(secondHandler).not.toHaveBeenCalled();
      client.close();
    }
  });

  it("retains larger replay tails for temporary chats and suppresses notices and replay on discard", async () => {
    // Ignores in-flight task notices after discard while delivering regular chat notices.
    {
      const { client, socket } = openClient();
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
      resetScenario();
    }

    // Retains 20k replay tail for temporary chats vs 2k for regular chats and clears on discard.
    {
      const { client, socket } = openClient();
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
    }
  });

  it("emits live task notices and previews unmounted turn replies across missing chunks and disconnects", () => {
    // Live task notices, listener isolation, complete unmounted reply preview, no notice on replay.
    {
      const { client, socket } = openClient();
      const broken = client.onTaskNotice(() => { throw new Error("optional notification failed"); });
      const notice = vi.fn();
      const unsubscribe = client.onTaskNotice(notice);
      client.attach("away");
      const event = { event: "turn_end", chat_id: "away", turn_id: "turn", outcome: "completed" };
      const stream = { chat_id: "away", turn_id: "turn", stream_id: "answer" };
      socket.fakeMessage({ ...stream, event: "delta", turn_seq: 3, text: "All " });
      socket.fakeMessage({ ...stream, event: "reasoning_delta", turn_seq: 4, text: "private" });
      socket.fakeMessage({ ...stream, event: "delta", turn_seq: 5, text: "done." });
      socket.fakeMessage({ ...stream, event: "stream_end", text_from_seq: 3, turn_seq: 6 });
      expect(client.readTurnReply("away", "turn")).toBe("All done.");
      expect(client.readTurnReply("away", "other")).toBeUndefined();
      expect(client.readTurnReply("elsewhere", "turn")).toBeUndefined();
      socket.fakeMessage(event);
      expect(notice).toHaveBeenCalledWith({ event, temporary: false });
      const replay = vi.fn();
      client.onTranscript("away", replay);
      expect(replay).toHaveBeenCalledWith(event);
      expect(notice).toHaveBeenCalledOnce();
      broken();
      unsubscribe();
      client.close();
      resetScenario();
    }

    // Falls back on missed first chunk, resuming preamble, and progress message; accepts final message.
    {
      const { client, socket } = openClient();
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
      resetScenario();
    }

    // Falls back when an unmounted stream spans a disconnect without an authoritative final snapshot.
    {
      const { client } = openClient({ reconnect: true });
      client.attach("away");
      const first = { chat_id: "away", turn_id: "turn-1", stream_id: "answer-1" };
      lastSocket().fakeMessage({ ...first, event: "delta", turn_seq: 3, text: "Do " });
      // A re-attach on a healthy socket does not break the stream.
      lastSocket().fakeMessage({ ...first, event: "delta", turn_seq: 3, text_from_seq: 3, text: "Do " });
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
    }
  });

  it("tracks the latest user prompt per active turn across unmounted chats and clears it on turn_end", () => {
    const { client, socket } = openClient();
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

  it("routes chat messages and ACKs, and buffers transcript replay across subscribe/unsubscribe", () => {
    // Routes messages and message_accepted ACKs to the matching chat handler.
    {
      const client = createClient();
      const handlerA = vi.fn();
      const handlerAck = vi.fn();
      client.onChat("chat-a", handlerA);
      client.onChat("chat-ack", handlerAck);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      socket.fakeMessage({ event: "message", chat_id: "chat-a", text: "hi" });
      socket.fakeMessage({ event: "message", chat_id: "chat-b", text: "no" });
      expect(handlerA).toHaveBeenCalledTimes(1);
      expect(handlerA.mock.calls[0][0]).toMatchObject({ event: "message", chat_id: "chat-a", text: "hi" });

      client.sendMessage("chat-ack", "hello", undefined, { turnId: "turn-ack" });
      socket.fakeMessage({ event: "message_accepted", chat_id: "chat-ack", turn_id: "turn-ack" });
      expect(handlerAck).toHaveBeenCalledWith({
        event: "message_accepted", chat_id: "chat-ack", turn_id: "turn-ack",
      });
      client.close();
      resetScenario();
    }

    // Buffers transcript events independently of live observers.
    {
      const { client, socket } = openClient();
      socket.fakeMessage({ event: "delta", chat_id: "chat-queue", text: "a" });
      const observer = vi.fn();
      const secondObserver = vi.fn();
      client.onChat("chat-queue", observer);
      client.onChat("chat-queue", secondObserver);
      expect(observer).not.toHaveBeenCalled();
      expect(secondObserver).not.toHaveBeenCalled();
      socket.fakeMessage({ event: "delta", chat_id: "chat-queue", text: "b" });
      const handler = vi.fn();
      client.onTranscript("chat-queue", handler);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(handler.mock.calls[0][0]).toMatchObject({ event: "delta", text: "a" });
      expect(handler.mock.calls[1][0]).toMatchObject({ event: "delta", text: "b" });
      socket.fakeMessage({ event: "delta", chat_id: "chat-queue", text: "c" });
      expect(handler).toHaveBeenCalledTimes(3);
      for (const listener of [observer, secondObserver]) {
        expect(listener.mock.calls.map(([event]) => event.text)).toEqual(["b", "c"]);
      }
      client.close();
      resetScenario();
    }

    // Buffers after unsubscribe until the chat is subscribed again.
    {
      const client = createClient();
      const observer = vi.fn();
      client.onChat("chat-rejoin", observer);
      const h1 = vi.fn();
      const unsub = client.onTranscript("chat-rejoin", h1);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      socket.fakeMessage({ event: "delta", chat_id: "chat-rejoin", text: "live" });
      expect(h1).toHaveBeenCalledTimes(1);
      unsub();
      socket.fakeMessage({ event: "delta", chat_id: "chat-rejoin", text: "queued" });
      expect(h1).toHaveBeenCalledTimes(1);
      const h2 = vi.fn();
      const unsub2 = client.onTranscript("chat-rejoin", h2);
      expect(h2).toHaveBeenCalledTimes(1);
      expect(h2.mock.calls[0][0]).toMatchObject({ event: "delta", text: "queued" });
      unsub();
      socket.fakeMessage({ event: "delta", chat_id: "chat-rejoin", text: "next" });
      expect(h2).toHaveBeenCalledTimes(2);
      unsub2();
      const h3 = vi.fn();
      client.onTranscript("chat-rejoin", h3);
      expect(h3).not.toHaveBeenCalled();
      expect(observer.mock.calls.map(([event]) => event.text)).toEqual(["live", "queued", "next"]);
      client.close();
    }
  });

  it("dispatches pairing, runtime/turn model updates, and session catalog vs metadata updates", () => {
    const client = createClient();
    const pairing = vi.fn();
    client.onPairingChange(() => { throw new Error("view failed"); });
    const unsubPairing = client.onPairingChange(pairing);
    const runtimeModel = vi.fn();
    client.onRuntimeModelUpdate(runtimeModel);
    const chatModel = vi.fn();
    client.onChat("chat-a", chatModel);
    const sessionUpdate = vi.fn();
    const chatTitle = vi.fn();
    client.onSessionUpdate(sessionUpdate);
    client.onChat("chat-title", chatTitle);
    const sessionsChanged = vi.fn();
    const unsubSessionsChanged = client.onSessionsChanged(sessionsChanged);

    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();

    socket.fakeMessage({ event: "pairing_changed" });
    expect(pairing).toHaveBeenCalledTimes(1);
    expect(pairing).toHaveBeenCalledWith();
    unsubPairing();
    socket.fakeMessage({ event: "pairing_changed" });
    expect(pairing).toHaveBeenCalledTimes(1);

    socket.fakeMessage({
      event: "runtime_model_updated",
      model_name: "openai/gpt-4.1",
      model_preset: "fast",
    });
    expect(runtimeModel).toHaveBeenCalledWith("openai/gpt-4.1", "fast");

    const turnModelEvent = {
      event: "turn_model_updated",
      chat_id: "chat-a",
      model_name: "deepseek/deepseek-chat",
      model_preset: "Deep Research",
      fallback: true,
      reauth_provider: "openai_codex",
    };
    socket.fakeMessage(turnModelEvent);
    expect(chatModel).toHaveBeenCalledWith(turnModelEvent);

    socket.fakeMessage({ event: "sessions_changed" });
    unsubSessionsChanged();
    socket.fakeMessage({ event: "sessions_changed" });
    expect(sessionsChanged).toHaveBeenCalledTimes(1);
    expect(sessionUpdate).not.toHaveBeenCalled();

    socket.fakeMessage({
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
    expect(sessionUpdate).toHaveBeenCalledWith(
      "chat-title",
      "metadata",
      expect.objectContaining({ project_path: "/tmp/project" }),
    );
    expect(chatTitle).not.toHaveBeenCalled();
    client.close();
  });

  it("records goal_state per chat before notifying completion, without a transcript subscriber", () => {
    const { client, socket } = openClient();
    socket.fakeMessage({
      event: "goal_state",
      chat_id: "chat-goal-a",
      goal_state: { active: true, ui_summary: "Docs" },
    });
    socket.fakeMessage({
      event: "goal_state",
      chat_id: "chat-goal-b",
      goal_state: { active: true, objective: "Ship API" },
    });
    expect(client.getGoalState("chat-goal-a")).toEqual({ active: true, ui_summary: "Docs" });
    expect(client.getGoalState("chat-goal-b")).toEqual({ active: true, objective: "Ship API" });

    socket.fakeMessage({
      event: "goal_state",
      chat_id: "chat-goal-a",
      goal_state: { active: false },
    });
    expect(client.getGoalState("chat-goal-a")).toEqual({ active: false });

    socket.fakeMessage({ event: "goal_status", chat_id: "chat-goal-b", status: "running", started_at: 123 });
    const atCompletion = vi.fn();
    client.onRunCompletion((id) => atCompletion(client.getRunState(id).active, client.getGoalState(id)));
    const goal = { active: false, status: "blocked", recap: "Waiting for approval" };
    socket.fakeMessage({ event: "turn_end", chat_id: "chat-goal-b", goal_state: goal });
    expect(atCompletion).toHaveBeenCalledWith(false, goal);
    expect(client.getGoalState("chat-goal-b")).toEqual(goal);
    client.close();
  });

  it("correlates WebUI mutation replies, errors, timeouts, and closed-socket rejections", async () => {
    // Rejects before the authenticated socket opens without queuing.
    {
      const client = createClient();
      client.connect();
      await expect(client.requestMutation("settings.agent.update", {})).rejects.toMatchObject({
        status: 503,
        message: "WebUI connection is not open",
      });
      expect(lastSocket().sent).toEqual([]);
      client.close();
      resetScenario();
    }

    // Correlates successful replies, error replies, timeouts, and close rejections.
    {
      const { client, socket } = openClient();
      const okPending = client.requestMutation<{ saved: boolean }>(
        "settings.provider.update",
        { provider: "openrouter", apiKey: "secret" },
      );
      const okFrame = JSON.parse(socket.sent.at(-1)!);
      expect(okFrame).toMatchObject({
        type: "webui_request",
        action: "settings.provider.update",
        payload: { provider: "openrouter", apiKey: "secret" },
      });
      expect(okFrame.request_id).toEqual(expect.any(String));
      socket.fakeMessage({ event: "webui_response", request_id: okFrame.request_id, ok: true, result: { saved: true } });
      await expect(okPending).resolves.toEqual({ saved: true });

      const errPending = client.requestMutation("settings.channel.configure", {});
      const errRequestId = lastRequestId(socket);
      socket.fakeMessage({
        event: "webui_response",
        request_id: errRequestId,
        ok: false,
        error: { status: 400, message: "missing channel name" },
      });
      await expect(errPending).rejects.toMatchObject({ status: 400, message: "missing channel name" });

      const sentBeforeTimeout = socket.sent.length;
      const timedOut = expect(
        client.requestMutation("skill.install", { skill: "docs" }, 25),
      ).rejects.toMatchObject({
        status: 504,
        message: "WebUI request timed out after 25ms",
      });
      expect(socket.sent).toHaveLength(sentBeforeTimeout + 1);
      await vi.advanceTimersByTimeAsync(25);
      await timedOut;
      expect(socket.sent).toHaveLength(sentBeforeTimeout + 1);

      const closedPending = client.requestMutation("session.delete", { key: "websocket:chat-1" });
      socket.fakeCloseWithCode(1006);
      await expect(closedPending).rejects.toMatchObject({
        status: 503,
        message: "Socket closed before WebUI response",
      });
      client.close();
    }
  });

  it.each(["gateway.stop", "attachment.inspect", "temporary_chat.file_preview"])(
    "does not replay connection-owned %s after reconnect", async (action) => {
      const { client, socket } = openClient({ reconnect: true, maxBackoffMs: 10 });
      const result = client.requestMutation(action).catch(error => error);
      expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ type: "webui_request", action, payload: {} });
      socket.fakeCloseWithCode(1006);
      await vi.advanceTimersByTimeAsync(20);
      const next = lastSocket();
      next.fakeOpen();
      expect(next.sent).toEqual([]);
      await expect(result).resolves.toMatchObject({ status: 503 });
      client.close();
    },
  );

  it("sends a sidebar write from an open listener only once alongside a pending archive", async () => {
    const { client, socket } = openClient({ reconnect: true, maxBackoffMs: 10 });
    const archive = client.archiveSessions(["websocket:a"], true);
    socket.close();
    let sidebar: Promise<unknown> | undefined;
    client.onStatus(status => {
      if (status === "open") sidebar = client.requestMutation("sidebar.update");
    });
    await vi.advanceTimersByTimeAsync(20);
    const next = lastSocket();
    next.fakeOpen();
    expect(next.sent).toHaveLength(2);
    expect(next.sent).toContain(socket.sent[0]);
    const fresh = next.sent.map(raw => JSON.parse(raw)).find(frame => frame.action === "sidebar.update");
    next.fakeMessage({ event: "webui_response", request_id: fresh.request_id, ok: true, result: "saved" });
    next.fakeMessage({ event: "webui_response", request_id: lastRequestId(socket), ok: true, result: { ok: true } });
    await expect(sidebar).resolves.toBe("saved");
    await expect(archive).resolves.toEqual({ ok: true });
    client.close();
  });

  it("checks the same bytes it sends against the current transport limit on every attempt", async () => {
    const { client, socket } = openClient({ reconnect: true, maxBackoffMs: 10, maxFrameBytes: 1024 });
    const toJSON = vi.fn(() => ({ name: "中".repeat(80) }));
    const result = client.requestMutation("sidebar.update", { toJSON }).catch(error => error);
    expect(toJSON).toHaveBeenCalledTimes(1);
    socket.close();
    client.updateMaxFrameBytes(200);
    await vi.advanceTimersByTimeAsync(20);
    const next = lastSocket();
    next.fakeOpen();
    expect(next.sent).toEqual([]);
    await expect(result).resolves.toMatchObject({ status: 413 });
    client.close();
  });

  it("replays exact serialized WebUI mutations on reconnect unless timed out", async () => {
    {
      const { client, socket: firstSocket } = openClient({ reconnect: true, maxBackoffMs: 10 });
      const payload = { id: "daily-summary", options: { force: false } };
      const pending = client.requestMutation<{ ran: boolean }>("automation.run", payload);
      const frame = firstSocket.sent.at(-1)!;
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
      client.close();
      resetScenario();
    }

    {
      const { client, socket: firstSocket } = openClient({ reconnect: true, maxBackoffMs: 1_000 });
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
      client.close();
    }
  });

  it("sends correlated archiveSessions and large setSidebarState mutations and delivers sidebar broadcasts", async () => {
    {
      const { client, socket } = openClient();
      const keys = ["websocket:a", "websocket:b"];
      const pending = client.archiveSessions(keys, true);
      const request = JSON.parse(socket.sent[0]);
      expect(request).toEqual({
        type: "webui_request",
        request_id: expect.any(String),
        action: "sessions.archive",
        payload: { keys, archived: true },
      });
      socket.fakeMessage({ event: "webui_response", request_id: request.request_id, ok: true, result: { ok: true } });
      await expect(pending).resolves.toEqual({ ok: true });
      client.close();
      resetScenario();
    }

    {
      const client = createClient();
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
        workbench: {
          version: 1,
          tabs: {
            "tab:websocket:a": {
              explicit: true,
              title: "Research",
              paneKeys: ["websocket:a", "websocket:b"],
              layoutPaneKeys: ["websocket:a", "websocket:b"],
              splitRatios: [0.5, 0.5],
              layout: "columns",
            },
          },
        },
        view: { density: "comfortable", show_archived: false, sort: "manual" },
        updated_at: null,
      };
      const handler = vi.fn();
      client.onSidebarStateUpdate(handler);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      const pending = client.setSidebarState(state);

      const [serialized] = socket.sent;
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
      socket.fakeMessage({ event: "webui_response", request_id: request.request_id, ok: true, result: state });
      await expect(pending).resolves.toEqual(state);
      const broadcast = { ...state, updated_at: "2026-08-11T08:00:00Z" };
      socket.fakeMessage({ event: "sidebar_state_updated", state: broadcast });
      expect(handler).toHaveBeenCalledWith(broadcast);
      client.close();
    }
  });

  it("handles user shell (bang) commands with receipts, rejections, and no reconnect queueing", async () => {
    // Receipt without taking over an active run or replaying on reconnect.
    {
      const { client, socket } = openClient({ reconnect: true });
      socket.fakeMessage({ event: "goal_status", chat_id: "shell", status: "running", turn_id: "agent", started_at: 12_345 });
      const run = client.getRunState("shell");
      const pending = client.sendUserShellCommand("shell", "!pwd", { turnId: "bang" });
      expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({
        type: "message", chat_id: "shell", content: "!pwd", turn_id: "bang", webui: true, user_shell: true,
      });
      socket.fakeMessage({ event: "message_accepted", chat_id: "shell", turn_id: "bang", starts_turn: false, active_turn_id: "agent", started_at: 12_345 });
      await expect(pending).resolves.toBeUndefined();
      socket.fakeMessage({ event: "message", chat_id: "shell", turn_id: "bang", text: "Exit code: 0" });
      expect(client.getRunState("shell")).toEqual(run);
      socket.close();
      await vi.advanceTimersByTimeAsync(1_000);
      lastSocket().fakeOpen();
      expect(lastSocket().sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === "message")).toEqual([]);
      client.close();
      resetScenario();
    }

    // Does not queue a failed bang command for reconnect (disconnected or write failure).
    for (const failure of ["disconnected", "write failure"] as const) {
      const client = createClient({ reconnect: true });
      client.connect();
      const socket = lastSocket();
      if (failure === "write failure") {
        socket.fakeOpen();
        vi.spyOn(socket, "send").mockImplementationOnce(() => { throw new Error("send failed"); });
      }
      await expect(client.sendUserShellCommand("shell", "!pwd", { turnId: "bang" }), failure).rejects.toThrow();
      expect(client.getRunState("shell").active, failure).toBe(false);
      socket.close();
      await vi.advanceTimersByTimeAsync(1_000);
      lastSocket().fakeOpen();
      expect(lastSocket().sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === "message"), failure).toEqual([]);
      client.close();
      resetScenario();
    }

    // Reports a gateway-rejected bang command to its receipt waiter.
    {
      const { client, socket } = openClient({ reconnect: true });
      const pending = client.sendUserShellCommand("shell", "!pwd", { turnId: "bang" });
      socket.fakeMessage({
        event: "error",
        chat_id: "shell",
        turn_id: "bang",
        detail: "workspace_scope_rejected",
        reason: "Workspace unavailable",
      });
      await expect(pending).rejects.toThrow("Workspace unavailable");
      client.close();
    }
  });

  it("handles silent system commands including concurrent events, errors, and socket close", async () => {
    {
      const client = createClient();
      const chatHandler = vi.fn();
      client.onChat("chat-x", chatHandler);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();

      const pending = client.sendSystemCommand("chat-x", "  /model fast  ", { timeoutMs: 1_000 });
      const frame = JSON.parse(socket.sent.at(-1)!);
      expect(frame).toMatchObject({ type: "message", chat_id: "chat-x", content: "/model fast", webui: true });
      expect(frame.turn_id).toMatch(/^webui-system:/);

      socket.fakeMessage({ event: "message", chat_id: "chat-x", text: "normal reply", turn_id: "normal-turn" });
      socket.fakeMessage({ event: "message", chat_id: "chat-x", text: "Switched model preset to fast.", turn_id: frame.turn_id });

      await expect(pending).resolves.toMatchObject({ text: "Switched model preset to fast.", turn_id: frame.turn_id });
      expect(chatHandler).toHaveBeenCalledTimes(1);
      expect(chatHandler).toHaveBeenCalledWith(expect.objectContaining({ text: "normal reply", turn_id: "normal-turn" }));

      const rejected = client.sendSystemCommand("chat-x", "/model invalid");
      const rejectedFrame = JSON.parse(socket.sent.at(-1) ?? "{}") as { turn_id?: string };
      expect(rejectedFrame.turn_id).toMatch(/^webui-system:/);
      socket.fakeMessage({
        event: "error",
        chat_id: "chat-x",
        turn_id: rejectedFrame.turn_id,
        detail: "message_rejected",
        reason: "invalid_command",
      });
      await expect(rejected).rejects.toThrow("message_rejected:invalid_command");

      const interrupted = client.sendSystemCommand("chat-x", "/model fast", { timeoutMs: 1_000 });
      socket.close();
      await expect(interrupted).rejects.toThrow("socket closed");
      client.close();
    }
  });

  it("does not upload expired audio or run a timed-out silent command when the socket opens", async () => {
    const client = createClient();
    client.connect();
    const audio = expect(client.transcribeAudio("data:audio/webm;base64,AAAA", { timeoutMs: 20 })).rejects.toThrow("timed out");
    const command = expect(client.sendSystemCommand("chat", "/model fast", { timeoutMs: 20 })).rejects.toThrow("timed out");
    client.sendMessage("chat", "keep me");
    await vi.advanceTimersByTimeAsync(20);
    await Promise.all([audio, command]);
    const socket = lastSocket();
    socket.fakeOpen();
    expect(socket.sent.map(raw => JSON.parse(raw))).toEqual([
      { type: "attach", chat_id: "chat" },
      expect.objectContaining({ type: "message", content: "keep me" }),
    ]);
    client.close();
  });

  it("handles audio transcription requests, results outside chat dispatch, errors, and socket close", async () => {
    const client = createClient();
    const handler = vi.fn();
    client.onChat("chat-a", handler);
    client.connect();
    const socket = lastSocket();
    socket.fakeOpen();

    const promise = client.transcribeAudio("data:audio/webm;base64,AAAA", { durationMs: 1234, timeoutMs: 1_000 });
    const frame = JSON.parse(socket.sent.at(-1)!);
    expect(frame).toMatchObject({
      type: "transcribe_audio",
      data_url: "data:audio/webm;base64,AAAA",
      duration_ms: 1234,
    });
    expect(typeof frame.request_id).toBe("string");
    socket.fakeMessage({ event: "transcription_result", request_id: frame.request_id, text: "hello from voice" });
    await expect(promise).resolves.toBe("hello from voice");
    expect(handler).not.toHaveBeenCalled();

    const errored = client.transcribeAudio("data:audio/webm;base64,AAAA", { timeoutMs: 1_000 });
    const errorFrame = JSON.parse(socket.sent.at(-1)!);
    socket.fakeMessage({ event: "transcription_error", request_id: errorFrame.request_id, detail: "not_configured" });
    await expect(errored).rejects.toThrow("not_configured");

    const dropped = client.transcribeAudio("data:audio/webm;base64,BBBB", { timeoutMs: 1_000 });
    socket.close();
    await expect(dropped).rejects.toThrow("socket closed");
    client.close();
  });

  it("tracks run status, subscribers, local stop, turn_end, and reconnect persistence", async () => {
    // Records goal_status without onChat, notifies subscribers, and replays running/idle state.
    {
      const client = createClient();
      const handler = vi.fn();
      client.onRunStatus(handler);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      socket.fakeMessage({ event: "goal_status", chat_id: "chat-status", status: "running", started_at: 12_345 });
      expect(client.getRunState("chat-status").startedAt).toBe(12_345);
      expect(handler).toHaveBeenCalledWith("chat-status", expect.objectContaining({ active: true, startedAt: 12_345 }));

      const lateHandler = vi.fn();
      client.onRunStatus(lateHandler);
      expect(lateHandler).toHaveBeenCalledWith("chat-status", expect.objectContaining({ active: true, startedAt: 12_345 }));

      socket.fakeMessage({ event: "goal_status", chat_id: "chat-status", status: "idle" });
      expect(client.getRunState("chat-status").startedAt).toBeNull();
      expect(handler).toHaveBeenCalledWith("chat-status", expect.objectContaining({ active: false, startedAt: null }));
      expect(lateHandler).toHaveBeenCalledWith("chat-status", expect.objectContaining({ active: false, startedAt: null }));

      const idleSubscriber = vi.fn();
      client.onRunStatus(idleSubscriber);
      expect(idleSubscriber).toHaveBeenCalledWith("chat-status", expect.objectContaining({ active: false, startedAt: null }));
      client.close();
      resetScenario();
    }

    // Clears local run strip immediately on finishRunLocally and on turn_end without idle.
    {
      const client = createClient();
      const handler = vi.fn();
      client.onRunStatus(handler);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();

      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-stop", status: "running", started_at: 12_345, turn_id: "turn-stop",
      });
      client.finishRunLocally("chat-stop");
      expect(client.getRunState("chat-stop").startedAt).toBeNull();
      expect(client.hasUnsettledRun("chat-stop")).toBe(false);
      expect(client.isRunCompleted("chat-stop", "turn-stop")).toBe(true);
      expect(handler).toHaveBeenLastCalledWith("chat-stop", expect.objectContaining({ active: false, startedAt: null }));

      socket.fakeMessage({ event: "goal_status", chat_id: "chat-strip", status: "running", started_at: 12_345 });
      socket.fakeMessage({ event: "turn_end", chat_id: "chat-strip" });
      expect(client.getRunState("chat-strip").startedAt).toBeNull();
      expect(handler).toHaveBeenLastCalledWith("chat-strip", expect.objectContaining({ active: false, startedAt: null }));
      client.close();
      resetScenario();
    }

    // Preserves durable run clocks and identities through transport reconnect.
    {
      const client = createClient({ reconnect: true, maxBackoffMs: 10 });
      const handler = vi.fn();
      client.onRunStatus(handler);
      client.connect();
      lastSocket().fakeOpen();
      lastSocket().fakeMessage({
        event: "goal_status", chat_id: "chat-strip", turn_id: "turn-strip", status: "running", started_at: 12_345,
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

      lastSocket().fakeMessage({ event: "turn_end", chat_id: "chat-strip", turn_id: "turn-strip" });
      expect(client.getRunState("chat-strip").startedAt).toBeNull();
      expect(client.getUnsettledRunChatIds()).toEqual([]);
      expect(client.isRunCompleted("chat-strip", "turn-strip")).toBe(true);
      expect(client.isRunCompleted("another-chat", "turn-strip")).toBe(false);
      expect(handler).toHaveBeenLastCalledWith("chat-strip", expect.objectContaining({ active: false, startedAt: null }));
      client.close();
    }
  });

  it("reconciles simultaneous submissions, timestamp-less running, delayed idle, and post-completion messages", () => {
    // Reconciles simultaneous client submissions to the gateway-owned turn.
    {
      const { client, socket } = openClient();
      client.sendMessage("shared-chat", "from terminal B", undefined, { turnId: "turn-b" });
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
      client.close();
      resetScenario();
    }

    // Settles running status without a start timestamp.
    {
      const { client, socket } = openClient();
      client.sendMessage("chat-legacy", "task", undefined, { turnId: "turn-legacy" });
      expect(client.hasUnsettledRun("chat-legacy")).toBe(true);
      const completed = vi.fn();
      client.onRunCompletion(completed);
      socket.fakeMessage({ event: "goal_status", chat_id: "chat-legacy", turn_id: "turn-legacy", status: "running" });
      expect(completed).toHaveBeenCalledWith("chat-legacy");
      expect(client.isRunCompleted("chat-legacy", "turn-legacy")).toBe(true);
      expect(client.hasUnsettledRun("chat-legacy")).toBe(false);
      expect(client.getRunTurnId("chat-legacy")).toBe("turn-legacy");
      client.close();
      resetScenario();
    }

    // Ignores a delayed idle event from an older turn after a new run starts.
    {
      const client = createClient();
      const chatHandler = vi.fn();
      const runHandler = vi.fn();
      client.onChat("chat-delayed-idle", chatHandler);
      client.onRunStatus(runHandler);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-delayed-idle", status: "running", started_at: 1_000, turn_id: "turn-old",
      });
      client.sendMessage("chat-delayed-idle", "next question", undefined, { turnId: "turn-new" });
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-delayed-idle", status: "running", started_at: 2_000, turn_id: "turn-new",
      });
      chatHandler.mockClear();
      runHandler.mockClear();

      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-delayed-idle", status: "idle", turn_id: "turn-old",
      });
      expect(client.getRunState("chat-delayed-idle").startedAt).toBe(2_000);
      expect(runHandler).not.toHaveBeenCalled();
      expect(chatHandler).not.toHaveBeenCalled();
      client.close();
      resetScenario();
    }

    // Delivers delayed progress, tool_hint, and reasoning messages after completion without reopening the turn.
    for (const kind of ["progress", "tool_hint", "reasoning"] as const) {
      const client = createClient();
      const handler = vi.fn();
      client.onChat("chat-late", handler);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-late", turn_id: "turn-late", status: "running", started_at: 123,
      });
      expect(client.getRunState("chat-late").startedAt, kind).toBe(123);
      socket.fakeMessage({ event: "turn_end", chat_id: "chat-late", turn_id: "turn-late" });
      const message = { event: "message", chat_id: "chat-late", turn_id: "turn-late", kind, text: "Late detail" };
      socket.fakeMessage(message);

      expect(handler, kind).toHaveBeenLastCalledWith(message);
      expect(client.isRunCompleted("chat-late", "turn-late"), kind).toBe(true);
      expect(client.getRunState("chat-late").startedAt, kind).toBeNull();
      expect(client.hasUnsettledRun("chat-late"), kind).toBe(false);
      client.close();
      resetScenario();
    }
  });

  it("handles recovery_state and attached recovery identities and Continue after loop guard", () => {
    for (const event of ["recovery_state", "attached"] as const) {
      // Waits for a canonical running identity after unscoped recovery starts.
      {
        const { client, socket } = openClient();
        socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "recovery:old-recovery", status: "running", started_at: 100 });
        socket.fakeMessage({ event: "turn_end", chat_id: "chat", turn_id: "recovery:old-recovery" });
        const state = { status: "resuming", recovery_id: "new-recovery", attempts: 1 };
        socket.fakeMessage(event === "recovery_state"
          ? { event, chat_id: "chat", ...state }
          : { event, chat_id: "chat", recovery_state: state });
        expect(client.getRunState("chat"), event).toMatchObject({ active: true, unsettled: false, latestTurnId: "recovery:old-recovery" });
        client.fenceCanonicalCompletedTurns("chat", ["recovery:old-recovery"]);
        expect(client.getRunState("chat"), event).toMatchObject({ active: true, unsettled: false, latestTurnId: "recovery:old-recovery" });
        socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "recovery:new-recovery", status: "running", started_at: 200 });
        expect(client.getRunState("chat"), event).toMatchObject({
          active: true, unsettled: true, latestTurnId: "recovery:new-recovery", startedAt: 200,
        });
        client.close();
        resetScenario();
      }

      // Prefers an explicit turn_id over recovery_id.
      {
        const { client, socket } = openClient();
        socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "turn-explicit", status: "running", started_at: 100 });
        socket.fakeMessage({ event: "turn_end", chat_id: "chat", turn_id: "turn-explicit" });
        const state = { status: "resuming", recovery_id: "new-recovery", attempts: 1 };
        socket.fakeMessage(event === "recovery_state"
          ? { event, chat_id: "chat", turn_id: "turn-explicit", ...state }
          : { event, chat_id: "chat", turn_id: "turn-explicit", recovery_state: state });
        expect(client.getRunState("chat"), event).toMatchObject({ active: false, unsettled: false, latestTurnId: "turn-explicit" });
        client.close();
        resetScenario();
      }
    }

    // Delivers a recovered state after the recovery turn ends.
    {
      const { client, socket } = openClient();
      const received = vi.fn();
      client.onTranscript("chat", received);
      socket.fakeMessage({ event: "recovery_state", chat_id: "chat", status: "resuming", recovery_id: "r1" });
      socket.fakeMessage({ event: "turn_end", chat_id: "chat", turn_id: "recovery:r1" });
      const recovered = { event: "recovery_state", chat_id: "chat", status: "recovered", recovery_id: "r1", reason: "continued" };
      socket.fakeMessage(recovered);
      expect(received).toHaveBeenCalledWith(recovered);
      expect(client.getRunState("chat").active).toBe(false);
      client.close();
      resetScenario();
    }

    // Allows Continue after fragment completion and loop guard, preserving reused canonical id live content.
    {
      const { client, socket } = openClient();
      socket.fakeMessage({ event: "recovery_state", chat_id: "chat", status: "resuming", recovery_id: "r1", attempts: 1 });
      socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "recovery:r1", status: "running", started_at: 100 });
      client.settleCompletedRunLifecycle("chat", ["recovery:r1"]);
      socket.fakeMessage({
        event: "attached",
        chat_id: "chat",
        recovery_state: { status: "awaiting_user", recovery_id: "r1", reason: "loop_guard", attempts: 1 },
      });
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
    }
  });

  it("reconciles canonical completion for submitted, guidance, delayed, and preflighted turns", () => {
    // Rejects completed snapshot missing a newer run.
    {
      const { client, socket } = openClient();
      const requestGeneration = client.getRunGeneration("chat-race");
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-race", status: "running", started_at: 12_345, turn_id: "turn-new",
      });
      expect(client.reconcileCanonicalCompletion("chat-race", requestGeneration, ["turn-old"])).toBe(false);
      expect(client.getRunState("chat-race").startedAt).toBe(12_345);
      client.close();
      resetScenario();
    }

    // Rejects user-only snapshot for incomplete submitted turn; accepts explicitly completed turn with no assistant row.
    {
      const { client } = openClient();
      client.sendMessage("chat-submitted", "question", undefined, { turnId: "turn-submitted" });
      expect(client.reconcileCanonicalCompletion("chat-submitted", client.getRunGeneration("chat-submitted"), [])).toBe(false);

      client.sendMessage("chat-empty-answer", "question", undefined, { turnId: "turn-empty-answer" });
      expect(client.reconcileCanonicalCompletion(
        "chat-empty-answer", client.getRunGeneration("chat-empty-answer"), ["turn-empty-answer"],
      )).toBe(true);
      client.close();
      resetScenario();
    }

    // Injected guidance (startsNewRun: false) does not register as an independently unsettled run.
    {
      const { client, socket } = openClient();
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-guidance", status: "running", started_at: 12_345, turn_id: "turn-active",
      });
      const requestGeneration = client.getRunGeneration("chat-guidance");
      client.sendMessage("chat-guidance", "focus on sources", undefined, { turnId: "turn-guidance", startsNewRun: false });
      expect(client.getRunGeneration("chat-guidance")).toBe(requestGeneration);
      expect(client.reconcileCanonicalCompletion(
        "chat-guidance",
        requestGeneration,
        ["turn-active"],
        { observedTurnIds: ["turn-active", "turn-guidance"], hasPendingToolCalls: false, activeTurnId: null },
      )).toBe(true);
      client.close();
      resetScenario();
    }

    // Accepts a completed snapshot representing a delayed running frame.
    {
      const { client, socket } = openClient();
      const requestGeneration = client.getRunGeneration("chat-delayed-run");
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-delayed-run", status: "running", started_at: 12_345, turn_id: "turn-complete",
      });
      expect(client.reconcileCanonicalCompletion("chat-delayed-run", requestGeneration, ["turn-complete"])).toBe(true);
      expect(client.getRunState("chat-delayed-run").startedAt).toBeNull();
      client.close();
      resetScenario();
    }

    // Preflights canonical completion without fencing or settling the turn.
    {
      const client = createClient();
      const chatHandler = vi.fn();
      client.onChat("chat-preflight", chatHandler);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      client.sendMessage("chat-preflight", "question", undefined, { turnId: "turn-preflight" });
      const requestGeneration = client.getRunGeneration("chat-preflight");

      expect(client.canReconcileCanonicalCompletion("chat-preflight", requestGeneration, ["turn-preflight"])).toBe(true);
      expect(client.canReconcileCanonicalCompletion("chat-preflight", requestGeneration, [])).toBe(false);
      socket.fakeMessage({ event: "delta", chat_id: "chat-preflight", turn_id: "turn-preflight", text: "still live" });
      expect(chatHandler).toHaveBeenCalledWith(expect.objectContaining({ event: "delta", text: "still live" }));
      client.close();
    }
  });

  it("reconciles supplement sends, stale-idle snapshots, and authority-required lifecycle turns", () => {
    // Unknown or observed supplement sends settle and discard queued frames on an idle canonical snapshot.
    {
      const { client, socket } = openClient();
      client.sendMessage("chat-never-arrived", "guidance", undefined, { turnId: "turn-never-arrived", startsNewRun: false });
      const requestGeneration = client.getRunGeneration("chat-never-arrived");
      socket.close();
      client.sendMessage("chat-never-arrived", "queued guidance", undefined, { turnId: "turn-queued-guidance", startsNewRun: false });
      const snapshot = { observedTurnIds: ["turn-queued-guidance"], hasPendingToolCalls: false, activeTurnId: null };
      expect(client.canReconcileCanonicalCompletion("chat-never-arrived", requestGeneration, [], snapshot)).toBe(true);
      expect(client.reconcileCanonicalCompletion("chat-never-arrived", requestGeneration, [], snapshot)).toBe(true);
      expect(client.hasUnsettledRun("chat-never-arrived")).toBe(false);
      vi.advanceTimersByTime(10_000);
      const reconnected = lastSocket();
      reconnected.fakeOpen();
      expect(reconnected.sent.some((raw) => raw.includes("turn-queued-guidance"))).toBe(false);
      client.close();
      resetScenario();
    }

    // Requires a supplied completion identity before closing an observed or unacknowledged lifecycle turn.
    {
      const client = createClient();
      const received = vi.fn();
      client.onChat("chat-authority", received);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      client.sendMessage("chat-authority", "question", undefined, { turnId: "turn-authority" });
      const requestGeneration = client.getRunGeneration("chat-authority");
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-authority", turn_id: "turn-authority", status: "running", started_at: 123,
      });
      const snapshot = {
        observedTurnIds: ["turn-authority"], hasPendingToolCalls: false, activeTurnId: null,
      };
      expect(client.canReconcileCanonicalCompletion("chat-authority", requestGeneration, [], snapshot)).toBe(false);
      expect(client.reconcileCanonicalCompletion("chat-authority", requestGeneration, [], snapshot)).toBe(false);
      expect(client.getRunState("chat-authority").startedAt).toBe(123);
      expect(client.hasUnsettledRun("chat-authority")).toBe(true);
      received.mockClear();
      socket.fakeMessage({ event: "delta", chat_id: "chat-authority", turn_id: "turn-authority", text: "Still running" });
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ event: "delta", text: "Still running" }));
      expect(client.reconcileCanonicalCompletion("chat-authority", requestGeneration, ["turn-authority"], snapshot)).toBe(true);
      expect(client.hasUnsettledRun("chat-authority")).toBe(false);
      client.close();
      resetScenario();
    }

    // Rejects pre-send idle snapshot for a newly accepted turn.
    {
      const { client, socket } = openClient();
      const staleGen = client.getRunGeneration("chat-stale-idle");
      client.sendMessage("chat-stale-idle", "question", undefined, { turnId: "turn-after-request" });
      socket.fakeMessage({ event: "message_accepted", chat_id: "chat-stale-idle", turn_id: "turn-after-request" });
      expect(client.reconcileCanonicalCompletion("chat-stale-idle", staleGen, [], {
        observedTurnIds: [], hasPendingToolCalls: false, activeTurnId: null,
      })).toBe(false);
      expect(client.hasUnsettledRun("chat-stale-idle")).toBe(true);
      client.close();
    }
  });

  it("fences completed turns without disrupting newer owners and bounds lifecycle tombstones", () => {
    // Settles an older completed turn without stopping its newer owner via canonical or fence.
    for (const source of ["canonical", "fence"] as const) {
      const { client, socket } = openClient();
      socket.fakeMessage({ event: "goal_status", chat_id: "chat-race", turn_id: "old", status: "running", started_at: 100 });
      const generation = client.getRunGeneration("chat-race");
      socket.fakeMessage({ event: "goal_status", chat_id: "chat-race", turn_id: "new", status: "running", started_at: 200 });
      const newerRun = client.getRunState("chat-race");
      const received = vi.fn();
      client.onChat("chat-race", received);

      if (source === "canonical") {
        expect(client.reconcileCanonicalCompletion("chat-race", generation, ["old"], {
          observedTurnIds: ["old"], hasPendingToolCalls: false, activeTurnId: null,
        }), source).toBe(false);
      } else {
        client.fenceCanonicalCompletedTurns("chat-race", ["old"]);
      }
      expect(client.isRunCompleted("chat-race", "old"), source).toBe(true);
      expect(client.getRunState("chat-race"), source).toEqual(newerRun);
      socket.fakeMessage({ event: "turn_end", chat_id: "chat-race", turn_id: "old" });
      expect(client.getRunState("chat-race"), source).toEqual(newerRun);
      const live = { event: "delta", chat_id: "chat-race", turn_id: "new", text: "New answer" };
      socket.fakeMessage(live);
      expect(received, source).toHaveBeenCalledWith(live);
      socket.fakeMessage({ event: "turn_end", chat_id: "chat-race", turn_id: "new" });
      socket.fakeMessage({ event: "goal_status", chat_id: "chat-race", turn_id: "new", status: "idle" });
      expect(client.getRunState("chat-race"), source).toMatchObject({ active: false, unsettled: false, startedAt: null });
      expect(client.getUnsettledRunChatIds(), source).toEqual([]);
      client.close();
      resetScenario();
    }

    // Notifies subscribers when a completion fence settles the latest run without its terminal frame.
    {
      const { client, socket } = openClient();
      socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "done", status: "running", started_at: 100 });
      const handler = vi.fn();
      client.onRunStatus(handler);
      client.fenceCanonicalCompletedTurns("chat", ["done"]);
      expect(client.getRunState("chat")).toMatchObject({ active: false, unsettled: false, latestTurnId: "done", startedAt: null });
      expect(handler).toHaveBeenLastCalledWith("chat", expect.objectContaining({ active: false, unsettled: false, startedAt: null }));
      socket.fakeMessage({ event: "goal_status", chat_id: "chat", turn_id: "done", status: "running", started_at: 999 });
      expect(client.getRunState("chat").active).toBe(false);
      client.close();
      resetScenario();
    }

    // Clears run cache and fences delayed frames after canonical completion while still delivering non-turn chat events.
    {
      const client = createClient();
      const chatHandler = vi.fn();
      const runHandler = vi.fn();
      client.onChat("chat-canonical", chatHandler);
      client.onRunStatus(runHandler);
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-canonical", status: "running", started_at: 12_345, turn_id: "turn-canonical",
      });
      const requestGeneration = client.getRunGeneration("chat-canonical");

      expect(client.reconcileCanonicalCompletion("chat-canonical", requestGeneration, ["turn-canonical"])).toBe(true);
      expect(client.getRunState("chat-canonical").startedAt).toBeNull();
      expect(runHandler).toHaveBeenLastCalledWith("chat-canonical", expect.objectContaining({ active: false, startedAt: null }));
      const deliveredBeforeLateFrames = chatHandler.mock.calls.length;

      socket.fakeMessage({ event: "delta", chat_id: "chat-canonical", text: " delayed", turn_id: "turn-canonical" });
      socket.fakeMessage({ event: "turn_end", chat_id: "chat-canonical", turn_id: "turn-canonical" });
      socket.fakeMessage({ event: "goal_status", chat_id: "chat-canonical", status: "idle", turn_id: "turn-canonical" });
      expect(chatHandler).toHaveBeenCalledTimes(deliveredBeforeLateFrames);
      expect(client.getRunState("chat-canonical").startedAt).toBeNull();

      const otherChat = vi.fn();
      client.onChat("other-chat", otherChat);
      const chatEvent = {
        event: "history_invalidated",
        chat_id: "chat-canonical",
      };
      socket.fakeMessage(chatEvent);
      expect(chatHandler).toHaveBeenLastCalledWith(chatEvent);
      expect(chatHandler).toHaveBeenCalledTimes(deliveredBeforeLateFrames + 1);
      expect(otherChat).not.toHaveBeenCalled();
      expect(client.hasUnsettledRun("chat-canonical")).toBe(false);
      expect(client.getRunState("chat-canonical").startedAt).toBeNull();
      client.close();
      resetScenario();
    }

    // Bounds fragment lifecycle tombstones without pruning buffered content or releasing the latest owner.
    {
      const { client, socket } = openClient();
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
    }
  });

  it("handles explicit turn rejections, rejection races, clock restoration, and workspace scope errors", () => {
    for (const detail of ["message_rejected", "attachment_rejected", "workspace_scope_rejected"] as const) {
      const { client, socket } = openClient();
      client.sendMessage("chat-rejected", "question", undefined, { turnId: "turn-rejected" });
      const requestGeneration = client.getRunGeneration("chat-rejected");
      expect(client.reconcileCanonicalCompletion("chat-rejected", requestGeneration, []), detail).toBe(false);
      socket.fakeMessage({ event: "error", chat_id: "chat-rejected", turn_id: "turn-rejected", detail, reason: "policy" });
      expect(client.reconcileCanonicalCompletion("chat-rejected", requestGeneration, []), detail).toBe(true);
      client.close();
      resetScenario();
    }

    // Older rejection does not settle or stop a newer run.
    {
      const { client, socket } = openClient();
      client.sendMessage("chat-rejection-race", "first", undefined, { turnId: "turn-old" });
      client.sendMessage("chat-rejection-race", "second", undefined, { turnId: "turn-new" });
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-rejection-race", status: "running", started_at: 2_000, turn_id: "turn-new",
      });
      const requestGeneration = client.getRunGeneration("chat-rejection-race");
      socket.fakeMessage({
        event: "error", chat_id: "chat-rejection-race", turn_id: "turn-old", detail: "message_rejected", reason: "text_too_large",
      });
      expect(client.getRunState("chat-rejection-race").startedAt).toBe(2_000);
      expect(client.reconcileCanonicalCompletion("chat-rejection-race", requestGeneration, [])).toBe(false);
      client.close();
      resetScenario();
    }

    // Restores previous turn clock when the newer running turn is rejected.
    {
      const { client, socket } = openClient();
      client.sendMessage("chat-reject-newer-clock", "first", undefined, { turnId: "turn-clock-first" });
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-reject-newer-clock", status: "running", started_at: 1_000, turn_id: "turn-clock-first",
      });
      client.sendMessage("chat-reject-newer-clock", "second", undefined, { turnId: "turn-clock-second" });
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-reject-newer-clock", status: "running", started_at: 2_000, turn_id: "turn-clock-second",
      });
      socket.fakeMessage({
        event: "error", chat_id: "chat-reject-newer-clock", turn_id: "turn-clock-second", detail: "message_rejected",
      });
      expect(client.getRunState("chat-reject-newer-clock").startedAt).toBe(1_000);
      expect(client.hasUnsettledRun("chat-reject-newer-clock")).toBe(true);
      client.close();
      resetScenario();
    }

    // Emits chat-level workspace scope rejection errors without disturbing unsettled turns.
    {
      const client = createClient();
      const errors: Array<{ kind: string; reason?: string; chatId?: string; turnId?: string }> = [];
      client.onError((e) => errors.push(e));
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      client.sendMessage("chat-a", "question", undefined, { turnId: "turn-active" });
      client.setWorkspaceScope("chat-a", {
        project_path: "/tmp/project", project_name: "project", access_mode: "restricted",
      });
      socket.fakeMessage({
        event: "error", chat_id: "chat-a", detail: "workspace_scope_rejected", reason: "chat_running",
      });
      expect(client.hasUnsettledRun("chat-a")).toBe(true);
      expect(errors).toEqual([{
        kind: "workspace_scope_rejected", reason: "chat_running", chatId: "chat-a", turnId: undefined,
      }]);
      client.close();
    }
  });

  it("preflights frame byte limits and attributes or rolls back 1009 closes safely", async () => {
    // Plain 1009 close emits message_too_big.
    {
      const client = createClient();
      const errors: Array<{ kind: string }> = [];
      client.onError((e) => errors.push(e));
      client.connect();
      lastSocket().fakeOpen();
      lastSocket().fakeCloseWithCode(1009);
      expect(errors).toEqual([{ kind: "message_too_big" }]);
      client.close();
      resetScenario();
    }

    // Preflights exact websocket frame bytes and rejects only the oversized turn.
    {
      const client = createClient({ maxFrameBytes: 180 });
      const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
      client.onError((error) => errors.push(error));
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      const sentBefore = socket.sent.length;
      client.sendMessage("chat-preflight-size", "x".repeat(500), undefined, { turnId: "turn-preflight-size" });
      expect(socket.sent).toHaveLength(sentBefore);
      expect(client.hasUnsettledRun("chat-preflight-size")).toBe(false);
      expect(errors).toEqual([{
        kind: "message_too_big", chatId: "chat-preflight-size", turnId: "turn-preflight-size",
      }]);
      client.close();
      resetScenario();
    }

    // Reauthentication may lower the allowed byte size while a message is queued.
    {
      const client = createClient({ maxFrameBytes: 1024 });
      const error = vi.fn();
      client.onError(error);
      client.connect();
      client.sendMessage("a", "猫".repeat(60), undefined, { turnId: "large" });
      client.sendMessage("b", "small", undefined, { turnId: "small" });
      client.updateMaxFrameBytes(180);
      lastSocket().fakeOpen();
      const messages = lastSocket().sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === "message");
      expect(messages.map(frame => frame.turn_id)).toEqual(["small"]);
      expect(error.mock.calls).toEqual([[{ kind: "message_too_big", chatId: "a", turnId: "large" }]]);
      expect(client.hasUnsettledRun("a")).toBe(false);
      expect(client.hasUnsettledRun("b")).toBe(true);
      client.close();
      resetScenario();
    }

    // Rolls back unacknowledged send on 1009 close before server acceptance.
    {
      const client = createClient();
      const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
      client.onError((error) => errors.push(error));
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      client.sendMessage("chat-too-big", "oversized", undefined, { turnId: "turn-too-big" });
      const requestGeneration = client.getRunGeneration("chat-too-big");
      socket.fakeCloseWithCode(1009);
      expect(errors).toEqual([{ kind: "message_too_big", chatId: "chat-too-big", turnId: "turn-too-big" }]);
      expect(client.reconcileCanonicalCompletion("chat-too-big", requestGeneration, [])).toBe(true);
      client.close();
      resetScenario();
    }

    // Preserves an accepted older run when a newer send closes 1009.
    {
      const client = createClient();
      const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
      client.onError((error) => errors.push(error));
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      client.sendMessage("chat-too-big-race", "first", undefined, { turnId: "turn-accepted" });
      socket.fakeMessage({ event: "message_accepted", chat_id: "chat-too-big-race", turn_id: "turn-accepted" });
      socket.fakeMessage({
        event: "goal_status", chat_id: "chat-too-big-race", status: "running", started_at: 1_000, turn_id: "turn-accepted",
      });
      client.sendMessage("chat-too-big-race", "oversized", undefined, { turnId: "turn-rejected" });
      const requestGeneration = client.getRunGeneration("chat-too-big-race");
      socket.fakeCloseWithCode(1009);
      expect(errors).toEqual([{ kind: "message_too_big", chatId: "chat-too-big-race", turnId: "turn-rejected" }]);
      expect(client.getRunState("chat-too-big-race").startedAt).toBe(1_000);
      expect(client.reconcileCanonicalCompletion("chat-too-big-race", requestGeneration, [])).toBe(false);
      client.close();
      resetScenario();
    }

    // Does not roll back a lifecycle send after its acceptance ACK.
    {
      const { client, socket } = openClient();
      client.sendMessage("chat-accepted", "question", undefined, { turnId: "turn-accepted" });
      const requestGeneration = client.getRunGeneration("chat-accepted");
      socket.fakeMessage({ event: "message_accepted", chat_id: "chat-accepted", turn_id: "turn-accepted" });
      socket.fakeCloseWithCode(1009);
      expect(client.reconcileCanonicalCompletion("chat-accepted", requestGeneration, [])).toBe(false);
      client.close();
      resetScenario();
    }

    // Does not attribute fallback 1009 across multiple unacknowledged chats.
    {
      const client = createClient();
      const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
      client.onError((error) => errors.push(error));
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      client.sendMessage("chat-size-a", "first", undefined, { turnId: "turn-size-a" });
      client.sendMessage("chat-size-b", "second", undefined, { turnId: "turn-size-b" });
      socket.fakeCloseWithCode(1009);
      expect(errors).toEqual([{ kind: "message_too_big" }]);
      expect(client.hasUnsettledRun("chat-size-a")).toBe(true);
      expect(client.hasUnsettledRun("chat-size-b")).toBe(true);
      client.close();
      resetScenario();
    }

    // Does not attribute 1009 to an unacknowledged message when another frame followed it.
    {
      const client = createClient();
      const errors: Array<{ kind: string; chatId?: string; turnId?: string }> = [];
      client.onError((error) => errors.push(error));
      client.connect();
      const socket = lastSocket();
      socket.fakeOpen();
      client.sendMessage("chat-before-audio", "question", undefined, { turnId: "turn-before-audio" });
      const transcription = client.transcribeAudio("data:audio/webm;base64,AAAA");
      socket.fakeCloseWithCode(1009);
      await expect(transcription).rejects.toThrow("socket closed");
      expect(errors).toEqual([{ kind: "message_too_big" }]);
      expect(client.hasUnsettledRun("chat-before-audio")).toBe(true);
      client.close();
    }
  });
});

describe("binary attachment transport", () => {
  it("uploads binary attachments over HTTP (including >65s progress and >1 MiB) and waits for WS ACK", async () => {
    // Keeps a progressing HTTP upload alive beyond the old 65-second limit.
    {
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), milliseconds);
        return controller.signal;
      });
      vi.stubGlobal("fetch", vi.fn().mockImplementation((_url, request: RequestInit) => new Promise((resolve, reject) => {
        request.signal?.addEventListener("abort", () => reject(new Error("Upload timed out")));
        setTimeout(() => resolve(Response.json({ reference: "slow-ref" }, { status: 201 })), 80_000);
      })));
      const { client, socket } = openClient();
      try {
        socket.fakeMessage({
          event: "ready", chat_id: "chat", client_id: "test",
          upload: { path: "/api/attachments", token: "cap" },
        });
        const delivery = client.sendAttachments("chat", "look", [
          { data_url: "data:text/plain;base64,eA==", name: "note.txt" },
        ], { turnId: "slow-upload" });
        expect(client.getRunState("chat")).toMatchObject({ active: true, startedAt: null });
        await vi.advanceTimersByTimeAsync(80_000);
        expect(socket.sent.some((frame) => frame.includes("slow-ref"))).toBe(true);
        socket.fakeMessage({ event: "message_accepted", chat_id: "chat", turn_id: "slow-upload" });
        await delivery;
      } finally {
        client.close();
        timeout.mockRestore();
        resetScenario();
      }
    }

    // Uploads >1 MiB as HTTP bytes and waits for a small WS reference ACK.
    {
      const fetchMock = vi.fn().mockResolvedValue(Response.json({ reference: "opaque-ref" }, { status: 201 }));
      vi.stubGlobal("fetch", fetchMock);
      const { client, socket } = openClient({ maxFrameBytes: 1024 * 1024 });
      try {
        socket.fakeMessage({
          event: "ready", chat_id: "chat", client_id: "test",
          upload: { path: "/api/attachments", token: "upload-capability" },
        });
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
      } finally {
        client.close();
        vi.unstubAllGlobals();
      }
    }
  });

  it("rejects oversized envelopes, HTTP upload errors, and connection changes while retaining drafts", async () => {
    // Rejects an oversized message envelope without waiting for an ACK and retains the draft.
    {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ reference: "ref" }, { status: 201 })));
      const { client, socket } = openClient({ maxFrameBytes: 256 });
      try {
        socket.fakeMessage({
          event: "ready", chat_id: "chat", client_id: "test",
          upload: { path: "/api/attachments", token: "cap" },
        });
        const draft = [{ data_url: "data:text/plain;base64,eA==", name: "note.txt" }];
        await expect(client.sendAttachments("chat", "x".repeat(400), draft)).rejects.toThrow("frame limit");
        expect(socket.sent.filter((value) => JSON.parse(value).type === "message")).toHaveLength(0);
        expect(draft[0].data_url).toBe("data:text/plain;base64,eA==");
      } finally {
        client.close();
        resetScenario();
      }
    }

    // Does not send a message after HTTP rejection or a connection change.
    {
      const fetchMock = vi.fn().mockResolvedValue(new Response("denied", { status: 401 }));
      vi.stubGlobal("fetch", fetchMock);
      const { client, socket } = openClient();
      try {
        socket.fakeMessage({
          event: "ready", chat_id: "chat", client_id: "test",
          upload: { path: "/api/attachments", token: "cap" },
        });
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
      } finally {
        client.close();
        vi.unstubAllGlobals();
      }
    }
  });
});
