import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useQueuedPrompt } from "@/components/thread/useQueuedPrompt";
import { activateReloadCache, clearReloadCache } from "@/lib/reload-cache";
import { RECENT_CONVERSATION_MS, RECENT_VIEW_MS, useActiveDialogues, useDialogueViews, type DialogueCandidate } from "@/hooks/use-active-dialogues";
import type { TaskNotice } from "@/lib/nanobot-client";

function host() {
  let receive: ((notice: TaskNotice) => void) | undefined;
  return {
    onTaskNotice(handler: (notice: TaskNotice) => void) { receive = handler; return () => { receive = undefined; }; },
    complete(chat_id: string, temporary = false) { receive?.({ temporary, event: { event: "turn_end", chat_id } }); },
  };
}

function candidate(chatId: string, attention: DialogueCandidate["attention"] = "idle", activity?: number): DialogueCandidate {
  return { title: chatId, attention, archived: false, session: {
    key: `websocket:${chatId}`, chatId, channel: "websocket", preview: chatId,
    createdAt: null, updatedAt: new Date().toISOString(), conversationActivityMs: activity,
  } };
}

const savedData = () => [localStorage, sessionStorage].map(store =>
  Array.from({ length: store.length }, (_, i) => [store.key(i), store.getItem(store.key(i)!)]));

afterEach(() => { cleanup(); clearReloadCache(); localStorage.clear(); vi.useRealTimers(); });

it("preserves positions across rank, title and status changes, appending after archive and re-entry", () => {
  const client = host();
  const a = candidate("a", "running"), b = candidate("b", "updated"), c = candidate("c", "recovery");
  a.project = { name: "nanobot", isGeneral: false };
  b.project = { name: "Topics", isGeneral: true };
  const { result, rerender } = renderHook((rows: DialogueCandidate[]) => useActiveDialogues(client, rows), { initialProps: [a, b] });
  expect(result.current.map(row => row.projectName)).toEqual(["nanobot", undefined]);
  const labels = () => result.current.map(row => `${row.title}:${row.reason}`);
  rerender([c, { ...b, title: "renamed", attention: "recovery" }, a]);
  expect(labels()).toEqual(["a:running", "renamed:recovery", "c:recovery"]);
  rerender([c, { ...a, archived: true }, b]);
  expect(labels()).toEqual(["b:updated", "c:recovery"]);
  rerender([a, c, b]);
  expect(labels()).toEqual(["b:updated", "c:recovery", "a:running"]);
});

it("expires recent messages without a shell render; metadata and stale attach hints do not keep them active", () => {
  vi.useFakeTimers();
  const client = host();
  const now = Date.now();
  const a = candidate("visible", "running", now - RECENT_CONVERSATION_MS + 500);
  a.session.runStartedAt = now / 1000;
  const b = candidate("renamed but quiet");
  const { result, rerender } = renderHook((rows: DialogueCandidate[]) => useActiveDialogues(client, rows), { initialProps: [a, b] });
  expect(result.current.map(row => row.reason)).toEqual(["running"]);
  rerender([b, { ...a, attention: "idle" }]);
  expect(result.current.map(row => row.reason)).toEqual(["recent"]);
  act(() => vi.advanceTimersByTime(500));
  expect(result.current).toEqual([]);
});

it("counts a temporary conversation's live completion on its host only and forgets it at expiry", () => {
  vi.useFakeTimers();
  const local = host(), remote = host();
  const before = savedData();
  const rows = [candidate("private")];
  const a = renderHook(() => useActiveDialogues(local, rows)), b = renderHook(() => useActiveDialogues(remote, rows));
  act(() => remote.complete("private", true));
  expect(b.result.current.map(row => row.reason)).toEqual(["recent"]);
  expect(a.result.current).toEqual([]);
  act(() => vi.advanceTimersByTime(RECENT_CONVERSATION_MS));
  expect(b.result.current).toEqual([]);
  expect(savedData()).toEqual(before);
});

it.each([false, true])("follows real composer queue membership, temporary=%s", temporary => {
  const client = host();
  const before = savedData();
  const rows = [candidate("away")];
  const shell = renderHook(() => useActiveDialogues(client, rows));
  const mountComposer = () => renderHook(() => useQueuedPrompt(temporary ? null : "away", {
    isStreaming: true, activeTurnId: "turn-1",
  }, { disabled: false, onSend: vi.fn(), validate: () => true, onSendAttempt: vi.fn() }, temporary ? "away" : undefined));
  const pane = mountComposer();
  act(() => { pane.result.current.enqueue(pane.result.current.collect({ text: "follow up" })); });
  expect(shell.result.current.map(row => row.reason)).toEqual(["queued"]);
  pane.unmount();
  if (temporary) {
    expect(shell.result.current).toEqual([]);
    expect(savedData()).toEqual(before);
  } else {
    expect(shell.result.current.map(row => row.reason)).toEqual(["queued"]);
    shell.unmount();
    const reopened = renderHook(() => useActiveDialogues(client, rows));
    expect(reopened.result.current.map(row => row.reason)).toEqual(["queued"]);
    const remountedPane = mountComposer();
    act(() => remountedPane.result.current.clear());
    expect(reopened.result.current).toEqual([]);
  }
});

it("renews explicit views, retaining only durable visits on same-gateway reload", () => {
  vi.useFakeTimers();
  const local = "ws://localhost:8765/ws";
  activateReloadCache(local);
  const client = host();
  const a = candidate("report", "idle", Date.now()), b = candidate("private");
  const mount = () => renderHook(() => {
    const { views, recordView } = useDialogueViews();
    const rows = useActiveDialogues(client, [a, b], views);
    return { recordView, reasons: rows.map(row => row.reason) };
  });
  let shell = mount();
  act(() => shell.result.current.recordView(a.session.key, false));
  const saved = savedData();
  act(() => shell.result.current.recordView(b.session.key, true));
  expect(shell.result.current.reasons).toEqual(["recent", "viewed"]);
  expect(savedData()).toEqual(saved);
  act(() => vi.advanceTimersByTime(RECENT_CONVERSATION_MS));
  expect(shell.result.current.reasons).toEqual(["viewed", "viewed"]);
  act(() => shell.result.current.recordView(a.session.key, false));
  shell.unmount();
  activateReloadCache("ws://localhost:9876/ws");
  shell = mount();
  expect(shell.result.current.reasons).toEqual([]);
  shell.unmount();
  activateReloadCache(local);
  act(() => vi.advanceTimersByTime(RECENT_VIEW_MS - 1));
  shell = mount();
  expect(shell.result.current.reasons).toEqual(["viewed"]);
  act(() => vi.advanceTimersByTime(1));
  expect(shell.result.current.reasons).toEqual([]);
});
