import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useQueuedPrompt } from "@/components/thread/useQueuedPrompt";
import { RECENT_CONVERSATION_MS, useActiveDialogues, type DialogueCandidate } from "@/hooks/use-active-dialogues";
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

afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); });

it("preserves positions across rank, title and status changes, appending after archive and re-entry", () => {
  const client = host();
  const a = candidate("a", "running"), b = candidate("b", "updated"), c = candidate("c", "recovery");
  const { result, rerender } = renderHook((rows: DialogueCandidate[]) => useActiveDialogues(client, rows), { initialProps: [a, b] });
  const labels = () => result.current.map(row => `${row.title}:${row.reason}`);
  rerender([c, { ...b, title: "renamed", attention: "recovery" }, a]);
  expect(labels()).toEqual(["a:running", "renamed:recovery", "c:recovery"]);
  rerender([c, { ...a, archived: true }, b]);
  expect(labels()).toEqual(["b:updated", "c:recovery"]);
  rerender([a, c, b]);
  expect(labels()).toEqual(["b:updated", "c:recovery", "a:running"]);
});

it("expires genuine activity without a render from the shell; visits, metadata and stale attach hints do not keep it alive", () => {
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
