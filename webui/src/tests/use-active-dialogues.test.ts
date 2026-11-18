import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useQueuedPrompt } from "@/components/thread/useQueuedPrompt";
import { RECENT_CONVERSATION_MS, RECENT_VIEW_MS, useActiveDialogues, useDialogueFeed, type TemporaryDialogue } from "@/hooks/use-active-dialogues";
import { NanobotClient } from "@/lib/nanobot-client";
import type { ActiveDialogueRow, InboundEvent, Outbound } from "@/lib/types";

class Socket {
  readyState = 0;
  sent: Outbound[] = [];
  onopen?: () => void;
  onmessage?: (e: MessageEvent) => void;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  open() { this.readyState = 1; this.onopen?.(); }
  close() { this.readyState = 3; }
  receive(event: InboundEvent) { this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) })); }
  get intents() { return this.sent.filter(f => f.type === "update_active_dialogue"); }
}

const stored = () => [sessionStorage, localStorage].map(store =>
  Array.from({ length: store.length }, (_, i) => [store.key(i), store.getItem(store.key(i)!)]));
const clients: NanobotClient[] = [];
function host() {
  let socket: Socket;
  const client = new NanobotClient({ url: "ws://test", reconnect: false,
    socketFactory: () => (socket = new Socket()) as unknown as WebSocket });
  clients.push(client);
  function connect() { client.connect(); socket.open(); }
  connect();
  return { client, get socket() { return socket; }, connect };
}
const key = (id: string) => `websocket:${id}`;
const row = (id: string, sequence: number, fields: Partial<ActiveDialogueRow> = {}): ActiveDialogueRow => ({
  key: key(id), sequence, viewed_until_ms: 0, active_until_ms: 0,
  queued: false, unread: false, running: false, recovery: false, ...fields,
});
function broadcastTo(...hosts: ReturnType<typeof host>[]) {
  return (...rows: ActiveDialogueRow[]) => act(() => {
    for (const { socket } of hosts) socket.receive({ event: "active_dialogues", rows });
  });
}
function candidate(id: string): TemporaryDialogue {
  return { title: `Topic ${id}`, attention: "idle", session: { key: key(id), channel: "websocket", chatId: id,
    preview: "", createdAt: null, updatedAt: null } };
}
function catalog(...ids: string[]) {
  return new Map(ids.map(id => [key(id), { ...candidate(id), project: { id: "p", key: "p", name: "Project", path: "p", isGeneral: false } }]));
}
const empty = new Set<string>();
function mount(client: NanobotClient, initialProps: Omit<Parameters<typeof useActiveDialogues>[1], "feed">) {
  return renderHook(props => {
    const feed = useDialogueFeed(client);
    const rows = useActiveDialogues(client, { ...props, feed });
    return { rows, recordView: feed.recordView, keys: rows.map(r => r.key) };
  }, { initialProps });
}
const initial = { temporary: [], archived: empty, deleting: empty, updatedChatIds: empty, visible: empty, catalog: catalog() };
afterEach(() => { cleanup(); for (const c of clients.splice(0)) c.close(); localStorage.clear(); sessionStorage.clear(); vi.useRealTimers(); });

it("uses the same durable admissions on two clients, interleaving private activity only on its origin", () => {
  const a = host(), b = host();
  const local = { ...initial, temporary: [candidate("private")], catalog: catalog("a", "b") };
  const left = mount(a.client, local), right = mount(b.client, initial);
  const broadcast = broadcastTo(a, b);
  expect(a.socket.sent).toContainEqual({ type: "get_active_dialogues" });
  expect(b.socket.sent).toContainEqual({ type: "get_active_dialogues" });
  const first = row("a", 1, { running: true });
  broadcast(first);
  act(() => left.result.current.recordView(key("private"), true));
  act(() => right.result.current.recordView(key("b"), false));
  expect(b.socket.intents).toEqual([{ type: "update_active_dialogue", key: key("b"), viewed: true, unread: false }]);
  const second = row("b", 2, { viewed_until_ms: Date.now() + RECENT_VIEW_MS });
  broadcast(first, second);
  expect(left.result.current.keys).toEqual([key("a"), key("private"), key("b")]);
  expect(right.result.current.keys).toEqual([key("a"), key("b")]); // no catalog yet

  left.rerender({ ...local, deleting: new Set([key("a")]), catalog: catalog("b") });
  expect(left.result.current.keys).toEqual([key("private"), key("b")]);
  const recovering = { ...second, recovery: true };
  broadcast(first, recovering);
  left.rerender(local); // undo uses the original slot, unlike real removal below
  right.rerender({ ...initial, catalog: catalog("b", "a") });
  expect(left.result.current.rows.map(r => r.title)).toEqual(["Topic a", "Topic private", "Topic b"]);
  expect(right.result.current.rows[1]).toMatchObject({ title: "Topic b", projectName: "Project", reason: "recovery" });
  broadcast(recovering);
  expect(left.result.current.keys).toEqual([key("private"), key("b")]);
  broadcast(recovering, { ...first, sequence: 3 });
  expect(left.result.current.keys).toEqual([key("private"), key("b"), key("a")]);
  expect(right.result.current.keys).toEqual([key("b"), key("a")]);
  expect(a.socket.intents).toEqual([]);
  expect(b.socket.intents).toHaveLength(1);
});

it("clears a visible pane once without renewing, and an already-unread peer doesn't reassert it", () => {
  const a = host(), b = host();
  const active = { ...initial, visible: new Set([key("news")]), catalog: catalog("news", "other") };
  const inactive = { ...initial, catalog: catalog("news", "other") };
  const left = mount(a.client, active), right = mount(b.client, inactive);
  const broadcast = broadcastTo(a, b);
  broadcast();
  const unread = new Set(["news"]);
  right.rerender({ ...inactive, updatedChatIds: unread });
  const news = row("news", 6, { unread: true });
  broadcast(news);
  const clear = { type: "update_active_dialogue", key: news.key, unread: false };
  expect(a.socket.intents).toEqual([clear]);
  for (let i = 0; i < 4; i++) left.rerender({ ...active, catalog: catalog("other", "news") });
  broadcast();
  right.rerender({ ...inactive, updatedChatIds: new Set(unread) }); // delayed duplicate notice
  expect(b.socket.intents).toEqual([{ ...clear, unread: true }]);
  expect(a.socket.intents).toEqual([clear]);

  left.unmount();
  const restored = mount(a.client, { ...active, catalog: catalog() });
  broadcast(row("other", 8, { queued: true }));
  expect(restored.result.current.keys).toEqual([key("other")]);
  expect(a.socket.intents).toEqual([clear]);
});

it("expires the active and viewed reasons separately, and uses the new snapshot on reconnect", () => {
  vi.useFakeTimers();
  const a = host();
  const shell = mount(a.client, initial);
  const broadcast = broadcastTo(a);
  broadcast(row("a", 1, { active_until_ms: Date.now() + 250, viewed_until_ms: Date.now() + 500 }));
  expect(shell.result.current.rows.map(r => r.reason)).toEqual(["recent"]);
  act(() => vi.advanceTimersByTime(250));
  expect(shell.result.current.rows.map(r => r.reason)).toEqual(["viewed"]);
  act(() => vi.advanceTimersByTime(250));
  expect(shell.result.current.keys).toEqual([]);
  act(() => { a.client.close(); a.connect(); });
  expect(a.socket.sent).toContainEqual({ type: "get_active_dialogues" });
  broadcast(row("new", 2, { unread: true }));
  expect(shell.result.current.rows.map(r => r.reason)).toEqual(["updated"]);
  expect(a.socket.intents).toEqual([]);
});

it.each([false, true])("publishes only real durable composer queue edges, temporary=%s", temporary => {
  const a = host();
  const local = temporary ? { ...initial, temporary: [candidate("away")] } : { ...initial, catalog: catalog("away") };
  const shell = mount(a.client, local);
  const broadcast = broadcastTo(a);
  const before = stored();
  const composer = renderHook(() => useQueuedPrompt(temporary ? null : "away", { isStreaming: true, activeTurnId: "turn" },
    { disabled: false, onSend: vi.fn(), validate: () => true, onSendAttempt: vi.fn() }, temporary ? "away" : undefined));
  act(() => { composer.result.current.enqueue(composer.result.current.collect({ text: "follow up" })); });
  const intent = { type: "update_active_dialogue", key: key("away"), queued: true };
  if (temporary) expect(a.socket.intents).toEqual([]);
  else {
    expect(a.socket.intents).toEqual([intent]);
    broadcast(row("away", 1, { queued: true }));
  }
  expect(shell.result.current.rows.map(r => r.reason)).toEqual(["queued"]);
  shell.rerender({ ...local, catalog: catalog() }); // not evidence of a dequeue
  act(() => composer.result.current.clear());
  if (temporary) expect(stored()).toEqual(before);
  else broadcast();
  expect(shell.result.current.rows).toEqual([]);
  expect(a.socket.intents).toEqual(temporary ? [] : [intent, { ...intent, queued: false }]);
});

it("reports channel unread and queue edges under the catalog key, even when the notice arrives first", () => {
  const a = host();
  const id = "channel.dG9waWM", key = "telegram:123:topic:5";
  const item = catalog(id).values().next().value!;
  const session = { ...item.session, key, kind: "channel" as const, channel: "telegram" };
  const shell = mount(a.client, initial);
  const updatedChatIds = new Set([id]);
  shell.rerender({ ...initial, updatedChatIds });
  expect(a.socket.intents).toEqual([]);
  a.client.setChannelSessions([session]);
  shell.rerender({ ...initial, catalog: new Map([[key, { ...item, session }]]), updatedChatIds });
  const composer = renderHook(() => useQueuedPrompt(id, { isStreaming: true, activeTurnId: "turn" },
    { disabled: false, onSend: vi.fn(), validate: () => true, onSendAttempt: vi.fn() }));
  act(() => { composer.result.current.enqueue(composer.result.current.collect({ text: "follow up" })); });
  a.client.setChannelSessions([]);
  shell.rerender(initial);
  act(() => composer.result.current.clear());
  expect(a.socket.intents).toEqual([
    { type: "update_active_dialogue", key, unread: true },
    { type: "update_active_dialogue", key, queued: true },
    { type: "update_active_dialogue", key, queued: false },
  ]);
});

it("counts a private live turn completion and expires it without any shared state or storage", async () => {
  vi.useFakeTimers();
  const a = host();
  const shell = mount(a.client, { ...initial, temporary: [candidate("private")] });
  const before = stored();
  const created = a.client.newTemporaryChat();
  const request = a.socket.sent.find(f => f.type === "new_temporary_chat")!;
  a.socket.receive({ event: "attached", chat_id: "private", temporary: true, request_id: request.request_id });
  await created;
  act(() => a.socket.receive({ event: "turn_end", chat_id: "private", turn_id: "t" }));
  expect(shell.result.current.rows.map(r => r.reason)).toEqual(["recent"]);
  act(() => vi.advanceTimersByTime(RECENT_CONVERSATION_MS));
  expect(shell.result.current.rows).toEqual([]);
  expect(a.socket.intents).toEqual([]);
  expect(stored()).toEqual(before);
});
