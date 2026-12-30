import { expect, mock, test } from "bun:test";
import { ClientRunLedger } from "../../packages/client-core/client-run-ledger.ts";
import { ClientStops } from "../../packages/client-core/client-stops.ts";
import { WaitingPromptQueue } from "../../packages/client-core/waiting-prompt.ts";

const draft = { id: "draft", text: "follow up", autoSendPageId: "page", autoAfterTurnId: "first" };
const idle = { isStreaming: false, activeTurnId: null, completedTurnIds: ["first"] };
const host = { persistent: true, pageId: () => "page", retired: () => false,
  persist() {}, retain() {}, release() {} };

test("stop retries cannot settle a run or release paused guidance", () => {
  const runs = new ClientRunLedger();
  const running = { kind: "status", activity: "running", startedAt: 10, turnId: "first" };
  for (const chatId of ["a", "b"]) runs.observe({ ...running, chatId });
  let changed;
  let status = "open";
  const timers = [];
  const stops = new ClientStops(runs, { getSnapshot: () => status, subscribe: fn => { changed = fn; } },
    (ms, fn) => { expect(ms).toBe(5000); timers.push(fn); return () => {}; });
  const seen = [];
  const unsubscribe = stops.subscribe("a", () => seen.push(stops.getSnapshot("a")));
  const queue = new WaitingPromptQueue([draft], host);
  queue.pause();
  const writes = [];
  const send = cmd => { writes.push(cmd); return true; };
  stops.request("a", () => false);
  expect(stops.getSnapshot("a")).toBe(false);
  stops.request("a", send);
  stops.request("a", send);
  timers[0]();
  expect(runs.getSnapshot("a").active).toBe(true);
  stops.request("a", send);
  timers[0]();
  expect(stops.getSnapshot("a")).toBe(true);
  stops.request("b", send);
  runs.observe({ kind: "completed", chatId: "a", turnId: "first" });
  expect(queue.observe(idle, false)).toBeNull();
  expect(queue.getSnapshot().items).toMatchObject([{ text: draft.text, autoPaused: true }]);
  expect(seen).toEqual([true, false, true, false]);
  unsubscribe();
  expect(stops.getSnapshot("b")).toBe(true);
  status = "reconnecting";
  changed();
  stops.request("b", send);
  expect(stops.getSnapshot("b")).toBe(false);
  expect(writes).toEqual(["/stop", "/stop", "/stop"]);
});

test("two observers can only consume a waiting message once, even with synchronous acceptance", () => {
  const queue = new WaitingPromptQueue([draft], host);
  const send = mock(() => true);
  const before = queue.getSnapshot();
  expect(queue.observe({ isStreaming: true, activeTurnId: "next" }, false)).toBeNull();
  expect(queue.send(before.items, draft.id, send)).toBe(false);
  expect(queue.observe(idle, false)).toBeNull();
  const done = { ...idle, completedTurnIds: ["next"] };
  expect(queue.observe(done, true)).toBeNull();
  const { items } = queue.getSnapshot();
  const first = queue.observe(done, false);
  const second = queue.observe(done, false);
  expect(first).toMatchObject({ text: "follow up", autoAfterTurnId: "next" });
  expect(second).toBe(first);
  expect(queue.send(items, first.id, send)).toBe(true);
  expect(queue.send(items, second.id, send)).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  expect(queue.getSnapshot().items).toEqual([]);
  expect(before.items[0].autoAfterTurnId).toBe("first");
  const restored = new WaitingPromptQueue([draft], { ...host, pageId: () => "other" });
  expect(restored.observe(idle, false)).toBeNull();
  expect(restored.getSnapshot().items).toMatchObject([{ text: draft.text, autoPaused: true }]);
});
