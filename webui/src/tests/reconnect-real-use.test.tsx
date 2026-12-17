import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { useEffect, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GatewayOfflineBanner } from "@/components/GatewayOfflineBanner";
import { preloadThreadShellSubtrees, ThreadShell } from "@/components/thread/ThreadShell";
import { ToastProvider } from "@/components/ui/toast";
import { useNanobotStream } from "@/hooks/useNanobotStream";
import { useReconnectRuns } from "@/hooks/useReconnectRuns";
import { NanobotClient } from "@/lib/nanobot-client";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import type { WebuiThreadPersistedPayload } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";

class Socket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  open() { this.readyState = 1; this.onopen?.(); }
  close() { this.readyState = 3; this.onclose?.(); }
  receive(payload: unknown) { this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent); }
}

interface Read {
  chat: string;
  signal: AbortSignal;
  resolve: (body: WebuiThreadPersistedPayload) => void;
  fail: (status: number) => void;
}

function history(chat: string, completed: string[], active: string | null = null): WebuiThreadPersistedPayload {
  return {
    schemaVersion: 3, sessionKey: `websocket:${chat}`, projection: "events",
    completed_turn_ids: completed, has_pending_tool_calls: active !== null, active_turn_id: active,
    page: { history_generation: "real-use", before_cursor: null, has_more_before: false },
    events: [
      ...completed.flatMap((turn) => [
        { event: "user_message" as const, chat_id: chat, turn_id: turn, turn_seq: 1,
          projection_id: `${chat}-${turn}-question`, text: `${chat} question ${turn}`, starts_turn: true },
        { event: "message" as const, chat_id: chat, turn_id: turn, turn_seq: 2,
          projection_id: `${chat}-${turn}-answer`, text: `${chat} answer ${turn}` },
        { event: "turn_end" as const, chat_id: chat, turn_id: turn, turn_seq: 3,
          projection_id: `${chat}-${turn}-end` },
      ]),
      ...(active ? [{ event: "user_message" as const, chat_id: chat, turn_id: active, turn_seq: 1,
        projection_id: `${chat}-${active}-question`, text: `${chat} question ${active}`, starts_turn: true }] : []),
    ],
  };
}

function harness() {
  const reads: Read[] = [];
  vi.stubGlobal("fetch", vi.fn((url: string, init: RequestInit) => {
    if (!String(url).includes("/webui-thread")) return Promise.resolve(new Response("{}", { status: 404 }));
    const key = decodeURIComponent(new URL(String(url), "http://test").pathname.split("/")[3]);
    return new Promise<Response>((resolve) => {
      reads.push({ chat: key.slice("websocket:".length), signal: init.signal as AbortSignal,
        // Deliberately allow delivery after cancellation: the consumer must reject it.
        resolve: (body) => resolve(new Response(JSON.stringify(body), { status: 200 })),
        fail: (status) => resolve(new Response("Synthetic failure", { status })) });
    });
  }));
  const sockets: Socket[] = [];
  const client = new NanobotClient({ url: "ws://test", reconnect: true, maxBackoffMs: 10,
    socketFactory: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket; } });
  client.connect();
  sockets[0].open();
  const token = () => "synthetic-token";
  const recovery = renderHook(() => useReconnectRuns(client, token));
  const socket = () => sockets.at(-1)!;
  const running = (chat: string, turn: string, startedAt: number) => socket().receive({
    event: "goal_status", chat_id: chat, turn_id: turn, status: "running", started_at: startedAt,
  });
  const reopen = async () => {
    act(() => socket().close());
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    await act(async () => { socket().open(); });
  };
  const cache = new ThreadMessageCache(() => false);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ClientProvider client={client} token="synthetic-token">{children}</ClientProvider>
  );
  const mount = (initialChat: string) => renderHook(({ chat }) => {
    const stream = useNanobotStream(chat, [], false, undefined, undefined, [], { key: `websocket:${chat}`, cache });
    useEffect(() => {
      let refreshOnNextOpen = client.status !== "open";
      return client.onStatus((status) => {
        if (status !== "open") refreshOnNextOpen = true;
        else { if (refreshOnNextOpen) stream.refreshHistory(); refreshOnNextOpen = false; }
      });
    }, [stream.refreshHistory]);
    return stream;
  }, { wrapper, initialProps: { chat: initialChat } });
  return { client, reads, socket, running, reopen, mount,
    close: () => { recovery.unmount(); client.close(); } };
}

function resetScenario() {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllTimers();
}

beforeAll(async () => { await preloadThreadShellSubtrees(); });
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("reconnect across chat selection and transport generations", () => {
  it.each([false, true])("keeps only the current socket's prefix when switching during recovery (second outage: %s)", async (secondOutage) => {
    const h = harness();
    const selected = h.mount("alpha");
    await act(async () => { h.reads[0].resolve(history("alpha", [], "old")); });
    const prefix = (turn: string) => act(() => h.socket().receive({
      event: "delta", chat_id: "alpha", turn_id: turn, stream_id: `${turn}-stream`,
      turn_seq: 3, text_from_seq: 3, text: `${turn} prefix`,
    }));
    const contents = () => selected.result.current.messages.map((row) => row.content);
    prefix("old");
    await h.reopen();
    prefix("new");
    expect(contents()).toContain("new prefix");
    selected.rerender({ chat: "beta" });
    if (secondOutage) await h.reopen();
    selected.rerender({ chat: "alpha" });

    // The replacement page can arrive before the remount's cumulative attach frame.
    const turn = secondOutage ? "latest" : "new";
    const page = history("alpha", [], turn);
    page.page!.history_generation = "replacement";
    const read = h.reads.filter((item) => item.chat === "alpha" && !item.signal.aborted).at(-1)!;
    await act(async () => { read.resolve(page); });
    const question = `alpha question ${turn}`;
    expect(contents()).toEqual(secondOutage ? [question] : [question, "new prefix"]);
    prefix(turn);
    expect(contents()).toEqual([question, `${turn} prefix`]);
    selected.unmount();
    h.close();
  });

  it("settles mounted turns and anonymous recovery across shared reconnect handoffs", async () => {
    const h1 = harness();
    act(() => h1.running("alpha", "turn-1", 100));
    const selected1 = h1.mount("alpha");
    await act(async () => { h1.reads[0].resolve(history("alpha", [], "turn-1")); });
    const reconcile = vi.spyOn(h1.client, "reconcileCanonicalCompletion");
    await h1.reopen();
    await act(async () => { h1.reads.at(-1)!.resolve(history("alpha", ["turn-1"])); });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(selected1.result.current.messages.map((message) => message.content)).toContain("alpha answer turn-1");
    expect(selected1.result.current.isStreaming).toBe(false);
    expect(h1.client.getUnsettledRunChatIds()).toEqual([]);
    selected1.unmount();
    h1.close();

    resetScenario();
    const h2 = harness();
    act(() => h2.running("alpha", "turn-1", 100));
    const selected2 = h2.mount("alpha");
    await act(async () => { h2.reads[0].resolve(history("alpha", [], "turn-1")); });
    await h2.reopen();
    const read = h2.reads.at(-1)!;
    expect(read.signal.aborted).toBe(false);
    await act(async () => { read.resolve(history("alpha", ["turn-1"], "turn-2")); });
    const completedFirst = h2.client.isRunCompleted("alpha", "turn-1");
    act(() => {
      h2.running("alpha", "turn-2", 200);
      h2.socket().receive({ event: "message", chat_id: "alpha", turn_id: "turn-2", text: "alpha live answer" });
      h2.socket().receive({ event: "turn_end", chat_id: "alpha", turn_id: "turn-2" });
    });
    const observed = { completedFirst, state: h2.client.getRunState("alpha"),
      streaming: selected2.result.current.isStreaming,
      contents: selected2.result.current.messages.map((message) => message.content) };
    selected2.unmount();
    h2.close();
    expect(observed).toMatchObject({ completedFirst: true,
      state: { active: false, unsettled: false, latestTurnId: "turn-2" }, streaming: false,
      contents: expect.arrayContaining(["alpha answer turn-1", "alpha live answer"]) });

    resetScenario();
    const h3 = harness();
    act(() => h3.running("alpha", "turn-1", 100));
    const selected3 = h3.mount("alpha");
    await act(async () => { h3.reads[0].resolve(history("alpha", [], "turn-1")); });
    act(() => h3.socket().receive({ event: "recovery_state", chat_id: "alpha", status: "resuming",
      recovery_id: "independent", attempts: 1 }));
    await h3.reopen();
    const body = { ...history("alpha", ["turn-1"]), has_pending_tool_calls: true };
    await act(async () => { h3.reads.at(-1)!.resolve(body); });
    expect(h3.client.isRunCompleted("alpha", "turn-1")).toBe(true);
    expect(h3.client.getRunState("alpha")).toMatchObject({ active: true, unsettled: false, startedAt: null });
    expect(selected3.result.current.isStreaming).toBe(true);
    act(() => h3.socket().receive({ event: "recovery_state", chat_id: "alpha", status: "recovered",
      recovery_id: "independent", attempts: 1 }));
    expect(h3.client.getRunState("alpha")).toMatchObject({ active: false, unsettled: false });
    expect(selected3.result.current.isStreaming).toBe(false);
    selected3.unmount();
    h3.close();
  });

  it("isolates chats across outages, abandoned switches, and scheduled refresh races", async () => {
    for (const obsoleteTiming of ["before", "after"] as const) {
      resetScenario();
      const h = harness();
      // Turn IDs are deliberately reused across chats; ownership is a chat/turn pair.
      act(() => { h.running("alpha", "turn-1", 100); h.running("beta", "turn-1", 101); });
      const selected = h.mount("alpha");
      await act(async () => { h.reads[0].resolve(history("alpha", [], "turn-1")); });
      await h.reopen();
      const firstRecovery = h.reads.slice(1);
      expect(firstRecovery.map((read) => read.chat).sort(), obsoleteTiming).toEqual(["alpha", "beta"]);
      selected.rerender({ chat: "beta" });
      expect(h.client.hasTranscript("alpha"), obsoleteTiming).toBe(false);
      expect(h.client.hasTranscript("beta"), obsoleteTiming).toBe(true);
      act(() => { h.running("alpha", "turn-2", 200); h.running("beta", "turn-2", 201); });
      // Cancel the whole first recovery batch before either old page returns.
      await h.reopen();
      expect(firstRecovery.every((read) => read.signal.aborted), obsoleteTiming).toBe(true);
      const secondRecovery = h.reads.slice(3);
      expect(secondRecovery.map((read) => read.chat).sort(), obsoleteTiming).toEqual(["alpha", "beta"]);
      const beforeStale = [h.client.getRunState("alpha"), h.client.getRunState("beta")];
      const deliverObsolete = async () => {
        const states = [h.client.getRunState("alpha"), h.client.getRunState("beta")];
        const cached = [h.client.threadCache.get("websocket:alpha"), h.client.threadCache.get("websocket:beta")];
        await act(async () => { for (const read of firstRecovery) read.resolve(history(read.chat, ["turn-1"])); });
        expect([h.client.getRunState("alpha"), h.client.getRunState("beta")], obsoleteTiming).toEqual(states);
        expect([h.client.threadCache.get("websocket:alpha"), h.client.threadCache.get("websocket:beta")], obsoleteTiming).toEqual(cached);
      };
      if (obsoleteTiming === "before") await deliverObsolete();
      // Unmount beta while its shared current read survives in background recovery.
      selected.rerender({ chat: "alpha" });
      const secondAlpha = secondRecovery.find((read) => read.chat === "alpha")!;
      const secondBeta = secondRecovery.find((read) => read.chat === "beta")!;
      await act(async () => { secondBeta.resolve(history("beta", ["turn-1"], "turn-2")); });
      expect(h.client.isRunCompleted("beta", "turn-1"), obsoleteTiming).toBe(true);
      expect(h.client.getRunState("alpha"), obsoleteTiming).toEqual(beforeStale[0]);
      const betaBeforeAlpha = h.client.getRunState("beta");
      await act(async () => { secondAlpha.resolve(history("alpha", ["turn-1"], "turn-2")); });
      expect(h.client.isRunCompleted("alpha", "turn-1"), obsoleteTiming).toBe(true);
      expect(h.client.getRunState("beta"), obsoleteTiming).toEqual(betaBeforeAlpha);
      if (obsoleteTiming === "after") await deliverObsolete();
      for (const chat of ["alpha", "beta"]) expect(h.client.getRunState(chat), obsoleteTiming).toMatchObject({ active: true, latestTurnId: "turn-2" });
      act(() => {
        for (const chat of ["alpha", "beta"]) {
          h.socket().receive({ event: "message", chat_id: chat, turn_id: "turn-2", turn_seq: 2,
            projection_id: `${chat}-turn-2-answer`, text: `${chat} answer turn-2` });
          h.socket().receive({ event: "turn_end", chat_id: chat, turn_id: "turn-2", turn_seq: 3 });
        }
      });
      for (const chat of ["alpha", "beta"]) expect(h.client.getRunState(chat), obsoleteTiming).toMatchObject({ active: false, unsettled: false });
      expect(h.client.getUnsettledRunChatIds(), obsoleteTiming).toEqual([]);
      expect(selected.result.current.messages.map((message) => message.content), obsoleteTiming).toEqual(expect.arrayContaining([
        "alpha answer turn-1", "alpha answer turn-2",
      ]));
      expect(selected.result.current.messages.every((message) => !message.content.includes("beta")), obsoleteTiming).toBe(true);
      act(() => h.running("alpha", "turn-3", 300));
      const alphaThird = h.client.getRunState("alpha");
      selected.rerender({ chat: "beta" });
      await act(async () => { h.reads.at(-1)!.resolve(history("beta", ["turn-1", "turn-2"])); });
      expect(h.client.getRunState("alpha"), obsoleteTiming).toEqual(alphaThird);
      expect(selected.result.current.messages.map((message) => message.content), obsoleteTiming).toEqual(expect.arrayContaining([
        "beta answer turn-1", "beta answer turn-2",
      ]));
      expect(selected.result.current.messages.every((message) => !message.content.includes("alpha")), obsoleteTiming).toBe(true);
      expect(selected.result.current.isStreaming, obsoleteTiming).toBe(false);
      act(() => {
        h.socket().receive({ event: "message", chat_id: "alpha", turn_id: "turn-3", text: "alpha answer turn-3" });
        h.socket().receive({ event: "turn_end", chat_id: "alpha", turn_id: "turn-3" });
      });
      expect(h.client.getUnsettledRunChatIds(), obsoleteTiming).toEqual([]);
      expect(selected.result.current.messages.every((message) => !message.content.includes("alpha")), obsoleteTiming).toBe(true);
      selected.unmount();
      h.close();
    }

    resetScenario();
    const hSwitch = harness();
    act(() => { hSwitch.running("alpha", "turn-1", 100); hSwitch.running("beta", "turn-1", 101); });
    const selectedSwitch = hSwitch.mount("alpha");
    selectedSwitch.rerender({ chat: "beta" });
    selectedSwitch.rerender({ chat: "alpha" });
    const [abandonedAlpha, abandonedBeta, currentAlpha] = hSwitch.reads;
    expect(abandonedAlpha.signal.aborted).toBe(true);
    expect(abandonedBeta.signal.aborted).toBe(true);
    act(() => hSwitch.running("alpha", "turn-2", 200));
    await act(async () => { currentAlpha.resolve(history("alpha", ["turn-1"], "turn-2")); });
    const before = hSwitch.client.getRunState("alpha");
    await act(async () => {
      abandonedAlpha.resolve(history("alpha", [], "turn-1"));
      abandonedBeta.resolve(history("beta", ["turn-1"]));
    });
    expect(hSwitch.client.getRunState("alpha")).toEqual(before);
    expect(selectedSwitch.result.current.messages.map((message) => message.content)).toContain("alpha answer turn-1");
    expect(selectedSwitch.result.current.messages.every((message) => !message.content.includes("beta"))).toBe(true);
    expect(hSwitch.client.isRunCompleted("beta", "turn-1")).toBe(false);
    act(() => {
      for (const [chat, turn] of [["alpha", "turn-2"], ["beta", "turn-1"]]) {
        hSwitch.socket().receive({ event: "turn_end", chat_id: chat, turn_id: turn });
      }
    });
    expect(hSwitch.client.getUnsettledRunChatIds()).toEqual([]);
    selectedSwitch.unmount();
    hSwitch.close();

    resetScenario();
    const hRace = harness();
    act(() => hRace.running("alpha", "turn-1", 100));
    const selectedRace = hRace.mount("alpha");
    await hRace.reopen();
    const oldRead = hRace.reads.at(-1)!;
    act(() => hRace.socket().close());
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    const canReconcile = hRace.client.canReconcileCanonicalCompletion.bind(hRace.client);
    let pageProcessed!: () => void;
    const processed = new Promise<void>((resolve) => { pageProcessed = resolve; });
    const preflights: boolean[] = [];
    vi.spyOn(hRace.client, "canReconcileCanonicalCompletion").mockImplementation((...args) => {
      const accepted = canReconcile(...args);
      if (args[2].includes("turn-1") && args[3]?.activeTurnId === "turn-2") {
        preflights.push(accepted);
        pageProcessed();
      }
      return accepted;
    });
    let readsBeforeSwitch = 0;
    await act(async () => {
      hRace.socket().open();
      hRace.running("alpha", "turn-2", 200);
      hRace.reads.at(-1)!.resolve(history("alpha", ["turn-1"], "turn-2"));
      await processed;
      readsBeforeSwitch = hRace.reads.length;
      selectedRace.rerender({ chat: "beta" });
    });
    act(() => {
      hRace.socket().receive({ event: "turn_end", chat_id: "alpha", turn_id: "turn-2" });
      hRace.socket().receive({ event: "session_updated", chat_id: "alpha", scope: "thread" });
    });
    const observed = { preflights, readsBeforeSwitch, oldReadAborted: oldRead.signal.aborted,
      state: hRace.client.getRunState("alpha"), unsettled: hRace.client.getUnsettledRunChatIds() };
    selectedRace.unmount();
    hRace.close();
    expect(observed).toMatchObject({ preflights: [false], readsBeforeSwitch: 3, oldReadAborted: true,
      state: { active: false, unsettled: false }, unsettled: [] });
  });

  it("reconciles reattach state across failed or fragment reads and preserves live or newly submitted turns", async () => {
    for (const read of ["failed", "fragment"] as const) {
      resetScenario();
      const h = harness();
      h.client.attach("alpha");
      act(() => h.running("alpha", "turn-1", 100));
      expect(h.client.getRunState("alpha").active, read).toBe(true);
      await h.reopen();
      await act(async () => {
        const pending = h.reads.at(-1)!;
        if (read === "failed") pending.fail(503);
        else pending.resolve({ ...history("alpha", []), page: {
          history_generation: "real-use", before_cursor: null, has_more_before: true,
          record_range: { turn: 1, start: 1, end: 2 },
        } });
      });
      expect(h.client.getRunState("alpha").active, read).toBe(true);
      act(() => {
        h.socket().receive({ event: "attached", chat_id: "alpha", live_turn_ids: [] });
        h.running("alpha", "turn-1", 100); // An older running frame was still on the bus.
      });
      expect(h.client.getRunState("alpha").active, read).toBe(false);
      h.close();
    }

    resetScenario();
    const hLive = harness();
    hLive.client.attach("alpha");
    act(() => {
      hLive.running("alpha", "finished", 100);
      hLive.running("alpha", "still-live", 200);
    });
    await hLive.reopen();
    act(() => {
      hLive.client.sendMessage("alpha", "new submission", undefined, { turnId: "new" });
      hLive.socket().receive({ event: "attached", chat_id: "alpha", live_turn_ids: ["still-live"] });
    });
    expect(hLive.client.getRunState("alpha").latestTurnId).toBe("new");
    expect(hLive.client.isRunCompleted("alpha", "new")).toBe(false);
    act(() => hLive.socket().receive({ event: "turn_end", chat_id: "alpha", turn_id: "new" }));
    expect(hLive.client.getRunState("alpha").active).toBe(true);
    act(() => hLive.socket().receive({ event: "turn_end", chat_id: "alpha", turn_id: "still-live" }));
    expect(hLive.client.getRunState("alpha").active).toBe(false);
    hLive.close();
  });

  it("recovers six chats beyond the read-concurrency limit after a failed page and repeated drops", async () => {
    const h = harness();
    const chats = Array.from({ length: 6 }, (_, index) => `chat-${index}`);
    act(() => { for (const chat of chats) h.running(chat, "turn-1", 100); });
    await h.reopen();
    const abandoned = [...h.reads];
    expect(abandoned).toHaveLength(4);
    await h.reopen();
    expect(abandoned.every((read) => read.signal.aborted)).toBe(true);
    const current = h.reads.slice(4);
    expect(current).toHaveLength(4);
    await act(async () => {
      current[0].fail(503);
      for (const read of current.slice(1)) read.resolve(history(read.chat, ["turn-1"]));
    });
    const remaining = h.reads.slice(8);
    expect(remaining.map((read) => read.chat).sort()).toEqual(["chat-4", "chat-5"]);
    await act(async () => { for (const read of remaining) read.resolve(history(read.chat, ["turn-1"])); });
    expect(h.client.getUnsettledRunChatIds()).toEqual(["chat-0"]);
    // A failed read is not success; the next real reconnect supplies its evidence.
    await h.reopen();
    expect(h.reads.slice(10).map((read) => read.chat)).toEqual(["chat-0"]);
    await act(async () => { h.reads[10].resolve(history("chat-0", ["turn-1"])); });
    await act(async () => { for (const read of abandoned) read.resolve(history(read.chat, [], "turn-1")); });
    expect(h.client.getUnsettledRunChatIds()).toEqual([]);
    for (const chat of chats) {
      expect(h.client.getRunState(chat)).toMatchObject({ active: false, unsettled: false });
      expect(h.client.threadCache.get(`websocket:${chat}`)?.completed_turn_ids).toEqual(["turn-1"]);
    }
    h.close();
  });

  it("surfaces the offline banner across reconnects and lets the user cancel a stalled new-topic wait without losing draft", async () => {
    const bannerSockets: Socket[] = [];
    const bannerClient = new NanobotClient({
      url: "ws://test",
      reconnect: true,
      maxBackoffMs: 5_000,
      socketFactory: () => {
        const sock = new Socket();
        bannerSockets.push(sock);
        return sock as unknown as WebSocket;
      },
    });
    bannerClient.connect();
    bannerSockets[0].open();

    const { unmount: unmountBanner } = render(<GatewayOfflineBanner client={bannerClient} />, { wrapper: ToastProvider });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Drop the socket and let a retry attempt bounce through connecting -> reconnecting.
    act(() => bannerSockets[0].close());
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // Simulate the reconnect attempt failing before 2s elapsed.
    act(() => bannerSockets.at(-1)?.close());
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Local gateway disconnected. Reconnecting…");
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("nanobot webui");

    const socketsBeforeRetry = bannerSockets.length;
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Retry now" }));
    });
    expect(bannerSockets.length).toBe(socketsBeforeRetry + 1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting");

    // If the manual retry fails, switch back from connecting status to the offline error toast.
    act(() => bannerSockets.at(-1)!.close());
    expect(screen.getByRole("alert")).toHaveTextContent("Local gateway disconnected. Reconnecting…");

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Retry now" }));
    });
    expect(bannerSockets.length).toBe(socketsBeforeRetry + 2);
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting");

    act(() => bannerSockets.at(-1)!.open());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Browser offline events (e.g., network drop or DevTools Offline) also surface the toast after 2s.
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.getByRole("alert")).toHaveTextContent("Local gateway disconnected. Reconnecting…");

    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    unmountBanner();
    bannerClient.close();

    resetScenario();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    const waitSockets: Socket[] = [];
    const waitClient = new NanobotClient({
      url: "ws://test",
      reconnect: true,
      maxBackoffMs: 5_000,
      socketFactory: () => {
        const sock = new Socket();
        waitSockets.push(sock);
        return sock as unknown as WebSocket;
      },
    });
    waitClient.connect();
    waitSockets[0].open();

    const onCreateWait = vi.fn(() => waitClient.newChat(60_000));
    const { unmount: unmountWait } = render(
      <ClientProvider client={waitClient} token="synthetic-token">
        <ThreadShell
          session={null}
          title="New chat"
          onToggleSidebar={() => {}}
          onCreateChat={onCreateWait}
        />
      </ClientProvider>,
    );

    const waitInput = screen.getByLabelText("Message input");
    fireEvent.change(waitInput, { target: { value: "Start offline-safe topic" } });
    fireEvent.keyDown(waitInput, { key: "Enter" });

    expect(onCreateWait).toHaveBeenCalledOnce();
    expect(screen.getByRole("status", { name: /^Thinking\b/ })).toBeVisible();

    // Disconnect while chat creation is in flight: label updates and Cancel escapes cleanly.
    act(() => waitSockets[0].close());
    await act(async () => {});
    unmountWait();
    waitClient.close();

    resetScenario();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    const cancelSockets: Socket[] = [];
    const cancelClient = new NanobotClient({
      url: "ws://test",
      reconnect: true,
      maxBackoffMs: 5_000,
      socketFactory: () => {
        const sock = new Socket();
        cancelSockets.push(sock);
        return sock as unknown as WebSocket;
      },
    });
    cancelClient.connect();
    cancelSockets[0].open();

    let rejectCreate!: (err: Error) => void;
    const onCreateCancel = vi.fn(() => new Promise<string>((_resolve, reject) => {
      rejectCreate = reject;
    }));
    const cancelSpy = vi.spyOn(cancelClient, "cancelPendingChat").mockImplementation(() => {
      rejectCreate(new Error("cancelled"));
      return true;
    });

    const { unmount: unmountCancel } = render(
      <ClientProvider client={cancelClient} token="synthetic-token">
        <ThreadShell
          session={null}
          title="New chat"
          onToggleSidebar={() => {}}
          onCreateChat={onCreateCancel}
        />
      </ClientProvider>,
    );

    const cancelInput = screen.getByLabelText("Message input");
    fireEvent.change(cancelInput, { target: { value: "Keep my draft" } });
    fireEvent.keyDown(cancelInput, { key: "Enter" });

    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    act(() => cancelSockets[0].close());
    expect(screen.queryByRole("status", { name: /^Thinking\b/ })).not.toBeInTheDocument();
    expect(screen.getByText("Waiting for connection to restore…")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });

    expect(cancelSpy).toHaveBeenCalledOnce();
    expect(screen.queryByText("Waiting for connection to restore…")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Message input")).toHaveValue("Keep my draft");

    unmountCancel();
    cancelClient.close();
  });
});
