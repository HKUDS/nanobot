import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { createRef, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { usePromptHistory } from "@/hooks/usePromptHistory";
import * as api from "@/lib/api";
import { NanobotClient } from "@/lib/nanobot-client";
import { ClientProvider } from "@/providers/ClientProvider";
import type { UIMessage, WebuiThreadPersistedPayload } from "@/lib/types";
import { ThreadViewport, type ThreadViewportHandle } from "@/components/thread/ThreadViewport";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { userPromptAnchors } from "@/components/thread/promptNavigation";
import { setAppLanguage } from "@/i18n";
import { mockBrowserFocus } from "./browser-focus";

vi.mock("@/lib/api", async (original) => ({ ...await original<typeof api>(), fetchPromptIndex: vi.fn(), fetchWebuiThread: vi.fn() }));
const index = Array.from({ length: 2000 }, (_, i) => ({
  id: `u${i}`, preview: `question ${i}`, answerPreview: "answer", createdAt: i + 1, cursor: String(i), turnId: `turn${i}`,
}));
const latest: UIMessage[] = [{ id: "u1999", content: "question 1999", role: "user", createdAt: 2000 }];
function page(start: number): WebuiThreadPersistedPayload {
  return {
    schemaVersion: 3, projection: "events",
    events: [
      { event: "user_message", chat_id: "a", projection_id: `u${start}`, text: `question ${start}`, starts_turn: true },
      { event: "message", chat_id: "a", projection_id: `a${start}`, text: "answer" },
    ],
    page: {
      before_cursor: String(start), after_cursor: String(start + 1), user_message_offset: start,
      has_more_before: start > 0, has_more_after: start < 1999,
    },
  };
}
function wrapper(enabled = true) {
  const client = new NanobotClient({ url: "ws://localhost:8765", reconnect: false });
  return ({ children }: { children: ReactNode }) => <ClientProvider client={client} token="test"
    webuiCapabilities={enabled ? ["webui.prompt-navigation.v1"] : []}>{children}</ClientProvider>;
}
function resetScenario() {
  cleanup();
  vi.mocked(api.fetchPromptIndex).mockReset().mockResolvedValue({ prompts: index, revision: "first" });
  vi.mocked(api.fetchWebuiThread).mockReset().mockImplementation(async (_token, _key, options) => {
    if (typeof options === "string") throw new Error("expected page options");
    return page(Number(options?.after ?? Number(options?.before) - 1));
  });
}
beforeEach(resetScenario);

it("opens a cold assistant search hit with one bounded read and keeps the live tail separate", async () => {
  const selection = { messageId: "a10", cursor: "10" };
  function Conversation({ messages }: { messages: UIMessage[] }) {
    const navigation = usePromptHistory("a", 1, messages, undefined, selection);
    return <ThreadViewport messages={messages} navigation={navigation} isStreaming />;
  }
  const view = render(<Conversation messages={latest} />, { wrapper: wrapper(false) });
  const region = screen.getByTestId("thread-message-region");
  Object.defineProperties(region, {
    scrollHeight: { configurable: true, value: 2400 }, clientHeight: { configurable: true, value: 600 },
  });
  const offsets = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    return this.dataset.searchHitId === selection.messageId ? 720 : 0;
  });
  try {
    await waitFor(() => expect(region.querySelector("[data-search-hit-id='a10']")).toHaveTextContent("answer"));
    await waitFor(() => expect(region.scrollTop).toBe(720));
  } finally { offsets.mockRestore(); }
  expect(api.fetchWebuiThread).toHaveBeenCalledTimes(1);
  expect(api.fetchWebuiThread).toHaveBeenCalledWith("test", "a", expect.objectContaining({ after: "10", limit: 24 }));
  expect(api.fetchPromptIndex).not.toHaveBeenCalled();
  const live = [...latest, { id: "live", role: "assistant" as const, content: "new live output", createdAt: 2001 }];
  view.rerender(<Conversation messages={live} />);
  expect(within(region).queryByText("new live output")).toBeNull();
  act(() => screen.getByRole("button", { name: /scroll to bottom/i }).click());
  await waitFor(() => expect(within(region).getByText("new live output")).toBeInTheDocument());
  expect(region.querySelector("[data-search-hit-id]")).toBeNull();
  expect(api.fetchWebuiThread).toHaveBeenCalledTimes(1);
});

it("does not jump to a reused positional ID in a replaced generation or an unversioned cache", async () => {
  const selection = { messageId: "u1999", generation: "original", cursor: "1999" };
  const props: { generation?: string; selection: api.SearchMessageTarget } = { generation: "replacement", selection };
  const { result, rerender } = renderHook(({ generation, selection }) => usePromptHistory("a", 1, latest, generation, selection),
    { initialProps: props, wrapper: wrapper(false) });
  expect(result.current.error).toMatch(/history changed/i);
  expect(result.current.target).toBeNull();
  expect(api.fetchWebuiThread).not.toHaveBeenCalled();
  const reused = page(1999);
  vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({ ...reused, page: { ...reused.page, history_generation: "replacement" } });
  rerender({ selection: { ...selection } });
  await waitFor(() => expect(result.current.error).toMatch(/history changed/i));
  expect(result.current.target).toBeNull();
  expect(result.current.window).toBeNull();
  expect(api.fetchWebuiThread).toHaveBeenCalledOnce();
  rerender({ selection: { ...selection }, generation: "original" });
  expect(result.current.target?.id).toBe("u1999");
  expect(result.current.window).toBeNull();
  expect(api.fetchWebuiThread).toHaveBeenCalledOnce();
});

it("aborts the selected page when the live history owner changes generation", async () => {
  const hit = { messageId: "a10", generation: "original", cursor: "10" };
  let finish!: (body: WebuiThreadPersistedPayload) => void;
  vi.mocked(api.fetchWebuiThread).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const { result, rerender } = renderHook(({ generation }) => usePromptHistory("a", 1, latest, generation, hit),
    { initialProps: { generation: "original" }, wrapper: wrapper(false) });
  const options = vi.mocked(api.fetchWebuiThread).mock.lastCall?.[2];
  if (typeof options !== "object") throw new Error("expected bounded search read");
  rerender({ generation: "replacement" });
  await act(async () => finish(page(10)));
  expect(options.signal?.aborted).toBe(true);
  expect(result.current.error).toMatch(/history changed/i);
  expect(result.current.searchRetryable).toBe(false);
  expect(result.current.target).toBeNull();
  expect(result.current.window).toBeNull();
  expect(api.fetchWebuiThread).toHaveBeenCalledOnce();
});

it("anchors a located search hit on the matched words, not the message row", async () => {
  const restore = mockBrowserFocus();
  const selection = { messageId: "a10", cursor: "10", query: "twenty minutes" };
  vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({
    ...page(10),
    events: [
      { event: "user_message", chat_id: "a", projection_id: "u10", text: "question 10", starts_turn: true },
      { event: "message", chat_id: "a", projection_id: "a10", text: "We waited twenty minutes, then twenty minutes more." },
    ],
  });
  function Conversation({ messages }: { messages: UIMessage[] }) {
    const navigation = usePromptHistory("a", 1, messages, undefined, selection);
    return <ThreadViewport messages={messages} navigation={navigation} isStreaming />;
  }
  const rects = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(
    [{ x: 40, y: 900, left: 40, top: 900, width: 80, height: 20, right: 120, bottom: 920 }] as unknown as DOMRectList,
  );
  render(<Conversation messages={latest} />, { wrapper: wrapper(false) });
  const region = screen.getByTestId("thread-message-region");
  Object.defineProperties(region, {
    scrollHeight: { configurable: true, value: 2400 }, clientHeight: { configurable: true, value: 600 },
  });
  const bounds = vi.spyOn(SVGElement.prototype, "getBoundingClientRect").mockImplementation(function (this: SVGElement) {
    return new DOMRect(40, Number(this.getAttribute("y")) - region.scrollTop, 80, 20);
  });
  try {
    await waitFor(() => expect(region.querySelector("[data-search-hit-id='a10'] [data-ink='search']")).not.toBeNull());
    await waitFor(() => expect(region.scrollTop).toBe(900));
  } finally {
    restore();
    bounds.mockRestore();
    rects.mockRestore();
  }
});

it("marks the folded bubble for a matching live answer slice without reading history", async () => {
  const messages: UIMessage[] = [latest[0],
    { id: "a", role: "assistant", content: "first part", createdAt: 2001 },
    { id: "b", role: "assistant", content: "second part", createdAt: 2002 },
    ...Array.from({ length: 125 }, (_, i) => ({ id: `later-${i}`, role: "user" as const, content: `Later ${i}`, createdAt: 2003 + i })),
  ];
  const selection = { messageId: "b" };
  function Conversation() {
    const navigation = usePromptHistory("a", 1, messages, undefined, selection);
    return <ThreadViewport messages={messages} navigation={navigation} isStreaming />;
  }
  render(<Conversation />, { wrapper: wrapper(false) });
  const region = screen.getByTestId("thread-message-region");
  await waitFor(() => expect(region.querySelector("[data-search-hit-id='b']")).toHaveTextContent("first part"));
  expect(region.querySelector("[data-search-hit-id='b']")).toHaveTextContent("second part");
  expect(api.fetchWebuiThread).not.toHaveBeenCalled();
});

it("does not report a failed search while only the independent prompt directory has failed", async () => {
  const hit = { messageId: "a10", cursor: "10" };
  vi.mocked(api.fetchPromptIndex).mockRejectedValue(new Error("Directory offline"));
  let finish!: (body: WebuiThreadPersistedPayload) => void;
  vi.mocked(api.fetchWebuiThread).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { result } = renderHook(() => usePromptHistory("a", 1, latest, undefined, hit), { wrapper: wrapper() });
  await act(async () => {});
  expect(result.current.operation).toBe("search");
  expect(result.current.loading).toBe(true);
  expect(result.current.error).toBeNull();
  await act(async () => finish(page(10)));
  expect(result.current.target?.id).toBe("a10");
  expect(result.current.operation).toBeNull();
  expect(result.current.error).toBe("Directory offline");
});

it("does not cancel a user's subsequent page read when the pane loses its search selection", async () => {
  const initialProps: { selection?: api.SearchMessageTarget } = { selection: { messageId: "a10", cursor: "10" } };
  const { result, rerender } = renderHook(({ selection }) => usePromptHistory("a", 1, latest, undefined, selection),
    { initialProps, wrapper: wrapper(false) });
  await waitFor(() => expect(result.current.target?.id).toBe("a10"));
  let finish!: (body: WebuiThreadPersistedPayload) => void;
  vi.mocked(api.fetchWebuiThread).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  act(() => result.current.older());
  rerender({ selection: undefined });
  await act(async () => finish(page(9)));
  expect(result.current.window?.messages[0].id).toBe("u9");
});

it("asks for a new selection, not a retry, when the selected history no longer exists", async () => {
  vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce(null);
  const hit = { messageId: "a10", generation: "original", cursor: "10" };
  const { result } = renderHook(() => usePromptHistory("a", 1, latest, "original", hit), { wrapper: wrapper(false) });
  await waitFor(() => expect(result.current.error).toMatch(/select the message again/i));
  expect(result.current.searchRetryable).toBe(false);
  expect(result.current.window).toBeNull();
  expect(result.current.target).toBeNull();
});

it("supersedes a cold read with a loaded hit, ignores its late result, and rejects a stale cursor", async () => {
  let finish!: (body: WebuiThreadPersistedPayload) => void;
  vi.mocked(api.fetchWebuiThread).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const cold: api.SearchMessageTarget = { messageId: "a10", cursor: "10" };
  const { result, rerender } = renderHook(({ selection }) => usePromptHistory("a", 1, latest, undefined, selection), {
    initialProps: { selection: cold }, wrapper: wrapper(false),
  });
  const options = vi.mocked(api.fetchWebuiThread).mock.lastCall?.[2];
  if (typeof options !== "object") throw new Error("expected bounded search read");
  rerender({ selection: { messageId: "u1999" } });
  await act(async () => finish(page(10)));
  expect(options.signal?.aborted).toBe(true);
  expect(result.current.window).toBeNull();
  expect(result.current.target?.id).toBe("u1999");
  expect(api.fetchWebuiThread).toHaveBeenCalledTimes(1);
  rerender({ selection: { messageId: "gone", cursor: "11" } });
  await waitFor(() => expect(result.current.error).toMatch(/history changed/i));
  expect(result.current.target).toBeNull();
  expect(result.current.window).toBeNull();
  expect(api.fetchWebuiThread).toHaveBeenCalledTimes(2);
});

it("filters silent preset switches, loads bounded windows, and respects host capability gating", async () => {
  vi.mocked(api.fetchPromptIndex).mockResolvedValue({
    prompts: [
      { ...index[0], preview: "/model fast", turnId: "webui-system:switch" },
      { ...index[1], preview: "/model fast" },
    ],
  });
  const filtered = renderHook(() => usePromptHistory("a", 1, []), { wrapper: wrapper() });
  await waitFor(() => expect(filtered.result.current.prompts.map(({ label }) => label)).toEqual(["/model fast"]));
  expect(filtered.result.current.prompts[0].id).toBe(index[1].id);
  resetScenario();

  const { result, rerender } = renderHook(({ messages }) => usePromptHistory("a", 1, messages), {
    wrapper: wrapper(), initialProps: { messages: latest },
  });
  await waitFor(() => expect(result.current.prompts).toHaveLength(2000));
  expect(api.fetchWebuiThread).not.toHaveBeenCalled();
  await act(async () => result.current.jump("u500"));
  expect(result.current.window?.userMessageOffset).toBe(500);
  expect(result.current.target?.id).toBe("u500");
  rerender({ messages: [...latest, { id: "live", role: "assistant", content: "new output", createdAt: 2001 }] });
  expect(result.current.window?.messages).toHaveLength(2);
  for (let i = 0; i < 8; i++) await act(async () => result.current.newer());
  expect(result.current.window?.messages).toHaveLength(6);
  expect(result.current.window?.userMessageOffset).toBe(506);
  await act(async () => result.current.older());
  expect(result.current.window?.userMessageOffset).toBe(505);
  expect(result.current.window?.messages).toHaveLength(6);
  expect(api.fetchWebuiThread).toHaveBeenLastCalledWith("test", "a", expect.objectContaining({ before: "506", limit: 24 }));
  act(() => result.current.latest());
  expect(result.current.window).toBeNull();
  expect(latest).toHaveLength(1);
  resetScenario();

  const gated = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper(false) });
  expect(gated.result.current.prompts[0].id).toBe("u1999");
  expect(api.fetchPromptIndex).not.toHaveBeenCalled();
  expect(api.fetchWebuiThread).not.toHaveBeenCalled();
});

it("reprojects long turns, shows tool-progress fragments, and scans past telemetry-only fragments", async () => {
  const events = [
    { event: "user_message" as const, chat_id: "a", projection_id: "u10", turn_id: "long", turn_seq: 1, text: "question", starts_turn: true },
    { event: "stream_end" as const, chat_id: "a", projection_id: "answer-1", turn_id: "long", turn_seq: 2, stream_id: "wire", text: "First", resuming: true, merge_next: true },
    { event: "message" as const, chat_id: "a", projection_id: "tool", turn_id: "long", turn_seq: 3, kind: "progress" as const, text: "tool()" },
    { event: "stream_end" as const, chat_id: "a", projection_id: "answer-2", turn_id: "long", turn_seq: 4, stream_id: "wire", text: "First second" },
    { event: "turn_end" as const, chat_id: "a", projection_id: "end", turn_id: "long", turn_seq: 5 },
  ];
  vi.mocked(api.fetchPromptIndex).mockResolvedValue({ prompts: [{ ...index[10], id: "u10", turnId: "long" }] });
  vi.mocked(api.fetchWebuiThread).mockImplementation(async (_token, _key, options) => {
    if (typeof options === "string") throw new Error("expected page options");
    const newer = options?.after === "next";
    return {
      schemaVersion: 3, projection: "events", events: newer ? events.slice(2) : events.slice(0, 2),
      page: {
        before_cursor: newer ? "next" : null, after_cursor: newer ? null : "next",
        has_more_before: newer, has_more_after: !newer, truncated_oversized_turn: true,
        record_range: { turn: 0, start: newer ? 2 : 0, end: newer ? 5 : 2 },
      },
    };
  });
  const longTurn = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
  await waitFor(() => expect(longTurn.result.current.prompts[0]?.id).toBe("u10"));
  await act(async () => longTurn.result.current.jump("u10"));
  await act(async () => longTurn.result.current.newer());
  const visible = (rows: UIMessage[]) => rows.map((row) => ({
    role: row.role, kind: row.kind, content: row.content, reasoning: row.reasoning, traces: row.traces,
  }));
  expect(visible(longTurn.result.current.window!.messages)).toEqual(visible(projectWebuiThreadMessages(projectThreadEvents(events))));
  expect(longTurn.result.current.window?.messages.filter((row) => row.role === "user")).toHaveLength(1);
  resetScenario();

  vi.mocked(api.fetchPromptIndex).mockResolvedValue({ prompts: [{ ...index[10], id: "u10", turnId: "long" }] });
  vi.mocked(api.fetchWebuiThread).mockImplementation(async (_token, _key, options) => {
    if (typeof options === "string") throw new Error("expected page options");
    const part = Number(options?.after === "10" ? 0 : options?.after);
    const partEvents = part === 0
      ? [{ event: "user_message" as const, chat_id: "a", projection_id: "u10", turn_id: "long", turn_seq: 1, text: "question", starts_turn: true }]
      : part === 4
        ? [{ event: "message" as const, chat_id: "a", projection_id: "answer", turn_id: "long", turn_seq: 5, text: "Visible answer" }]
        : [{
          event: "model_request" as const, chat_id: "a", projection_id: `request-${part}`, turn_id: "long", turn_seq: part + 1,
          request_id: `r${part}`, run_id: "run", sequence: part, phase: "started" as const,
        }];
    return {
      schemaVersion: 3, projection: "events", events: partEvents,
      page: {
        before_cursor: part ? String(part) : null, after_cursor: part < 4 ? String(part + 1) : null,
        has_more_before: part > 0, has_more_after: part < 4, truncated_oversized_turn: true,
        record_range: { turn: 0, start: part, end: part + 1 },
      },
    };
  });
  const telemetry = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
  await waitFor(() => expect(telemetry.result.current.prompts[0]?.id).toBe("u10"));
  await act(async () => telemetry.result.current.jump("u10"));
  await act(async () => telemetry.result.current.newer());
  await waitFor(() => expect(telemetry.result.current.window?.messages.map((row) => row.content)).toContain("Visible answer"));
  expect(api.fetchWebuiThread).toHaveBeenCalledTimes(5);
  resetScenario();

  const initial = page(10);
  initial.events = [{ event: "user_message", chat_id: "a", projection_id: "u10", turn_id: "long", turn_seq: 1, text: "question", starts_turn: true }];
  initial.page = { ...initial.page, record_range: { turn: 0, start: 0, end: 1 } };
  const toolProgress: WebuiThreadPersistedPayload = {
    ...page(11),
    events: [{
      event: "message", chat_id: "a", projection_id: "read-1", turn_id: "long", turn_seq: 2,
      kind: "progress", text: 'read_file({"path":"notes.md"})',
      tool_events: [{ call_id: "read-1", name: "read_file", phase: "end", arguments: { path: "notes.md" } }],
    }],
    page: { ...page(11).page, record_range: { turn: 0, start: 1, end: 2 } },
  };
  const hidden: WebuiThreadPersistedPayload = {
    ...page(12),
    events: [{
      event: "model_request", chat_id: "a", projection_id: "hidden-req", turn_id: "long", turn_seq: 3,
      request_id: "r-hidden", run_id: "run", sequence: 1, phase: "started",
    }],
    page: { ...page(12).page, record_range: { turn: 0, start: 2, end: 3 } },
  };
  let finish!: (body: WebuiThreadPersistedPayload) => void;
  vi.mocked(api.fetchWebuiThread)
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce(toolProgress)
    .mockResolvedValueOnce(hidden)
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const progressTurn = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
  await waitFor(() => expect(progressTurn.result.current.prompts).toHaveLength(2000));
  await act(async () => progressTurn.result.current.jump("u10"));
  const list = render(<ThreadMessages messages={progressTurn.result.current.window!.messages} />);
  await act(async () => progressTurn.result.current.newer());
  list.rerender(<ThreadMessages messages={progressTurn.result.current.window!.messages} />);
  expect(list.getByRole("button", { name: /^Worked/ })).toHaveTextContent(/1 lookup/);
  expect(progressTurn.result.current.loading).toBe(false);
  expect(api.fetchWebuiThread).toHaveBeenLastCalledWith("test", "a", expect.objectContaining({ after: "11" }));
  const textWithProgress = list.container.textContent;
  await act(async () => progressTurn.result.current.newer());
  list.rerender(<ThreadMessages messages={progressTurn.result.current.window!.messages} />);
  expect(list.container.textContent).toBe(textWithProgress);
  expect(progressTurn.result.current.loading).toBe(true);
  expect(api.fetchWebuiThread).toHaveBeenLastCalledWith("test", "a", expect.objectContaining({ after: "13" }));
  await act(async () => finish({
    ...page(13),
    events: [{ event: "message", chat_id: "a", projection_id: "answer", turn_id: "long", turn_seq: 4, text: "Visible answer" }],
    page: { has_more_after: false, record_range: { turn: 0, start: 3, end: 4 } },
  }));
  list.rerender(<ThreadMessages messages={progressTurn.result.current.window!.messages} />);
  expect(list.getByText("Visible answer")).toBeVisible();
  expect(progressTurn.result.current.loading).toBe(false);
});

it("retains completion metadata across forward and backward bookkeeping scans", async () => {
  for (const [count, outcome] of [[0, "exhausted"], [4, "exhausted"], [4, "error"]] as const) {
    const initial = page(10);
    initial.events = [
      { event: "user_message", chat_id: "a", projection_id: "u10", turn_id: "long", turn_seq: 1, text: "question", starts_turn: true },
      { event: "message", chat_id: "a", projection_id: "a10", turn_id: "long", turn_seq: 2, text: "answer" },
    ];
    initial.page = { ...initial.page, record_range: { turn: 0, start: 0, end: 2 } };
    vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce(initial);
    for (let part = 0; part < count; part++) {
      vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({
        ...page(11 + part),
        events: [{
          event: "model_request", chat_id: "a", request_id: `r${part}`, run_id: "run", sequence: part,
          phase: "completed", turn_id: "long", turn_seq: part + 3,
        }],
        page: { ...page(11 + part).page, record_range: { turn: 0, start: part + 2, end: part + 3 } },
      });
    }
    vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({
      ...page(11 + count),
      events: [{
        event: "turn_end", chat_id: "a", projection_id: "end", turn_id: "long", turn_seq: count + 3,
        latency_ms: 1234, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }],
      page: {
        has_more_after: outcome === "error", after_cursor: outcome === "error" ? "continue" : null,
        record_range: { turn: 0, start: count + 2, end: count + 3 },
      },
    });
    if (outcome === "error") vi.mocked(api.fetchWebuiThread).mockRejectedValueOnce(new Error("offline"));
    const { result } = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.prompts).toHaveLength(2000));
    await act(async () => result.current.jump("u10"));
    await act(async () => result.current.newer());
    expect(result.current.loading, `${count}:${outcome}`).toBe(false);
    expect(result.current.window?.hasMoreAfter, `${count}:${outcome}`).toBe(outcome === "error");
    expect(result.current.window?.messages.map((message) => message.content), `${count}:${outcome}`).toEqual(["question", "answer"]);
    expect(result.current.window?.messages.find((message) => message.id === "a10"), `${count}:${outcome}`).toMatchObject({
      latencyMs: 1234, completedAt: 1234, usage: { total_tokens: 15 },
    });
    if (outcome === "error") {
      expect(result.current.error).toBe("offline");
      vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce(page(20));
      await act(async () => result.current.newer());
      expect(api.fetchWebuiThread).toHaveBeenLastCalledWith("test", "a", expect.objectContaining({ after: "continue" }));
      expect(result.current.window?.messages.map((message) => message.content)).toContain("question 20");
    }
    resetScenario();
  }

  const backward = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
  await waitFor(() => expect(backward.result.current.prompts).toHaveLength(2000));
  await act(async () => backward.result.current.jump("u20"));
  for (let part = 6; part >= 2; part--) {
    vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({
      ...page(10 + part),
      events: part === 6
        ? [{ event: "turn_end", chat_id: "a", turn_id: "long", latency_ms: 1234, usage: { total_tokens: 15 } }]
        : [{ event: "model_request", chat_id: "a", turn_id: "long", request_id: `r${part}`, run_id: "run", sequence: part, phase: "completed" }],
      page: { ...page(10 + part).page, record_range: { turn: 0, start: part, end: part + 1 } },
    });
  }
  vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({
    ...page(10),
    events: [
      { event: "user_message", chat_id: "a", projection_id: "u10", turn_id: "long", text: "question", starts_turn: true },
      { event: "message", chat_id: "a", projection_id: "a10", turn_id: "long", text: "answer" },
    ],
    page: { ...page(10).page, record_range: { turn: 0, start: 0, end: 2 } },
  });
  await act(async () => backward.result.current.older());
  expect(api.fetchWebuiThread).toHaveBeenCalledTimes(7);
  expect(backward.result.current.loading).toBe(false);
  expect(backward.result.current.window?.messages.map((message) => message.content)).toEqual(["question", "answer"]);
  expect(backward.result.current.window?.messages.find((message) => message.id === "a10")).toMatchObject({
    latencyMs: 1234, completedAt: 1234, usage: { total_tokens: 15 },
  });
});

it("preserves fork boundaries when scanning forward and backward across history", async () => {
  for (const count of [0, 4] as const) {
    const initial = page(10);
    initial.events = [
      { event: "user_message", chat_id: "a", projection_id: "u10", turn_id: "forked", text: "Forked prompt", starts_turn: true },
      ...Array.from({ length: 24 }, (_, i) => ({
        event: "message" as const, chat_id: "a", projection_id: `a${i}`, turn_id: "forked", text: `answer ${i}`,
      })),
    ];
    const completion = { event: "turn_end" as const, chat_id: "a", turn_id: "forked", latency_ms: 1234 };
    if (count) initial.page = { ...initial.page, record_range: { turn: 0, start: 0, end: 25 } };
    else {
      initial.events.push(completion);
      initial.page = { ...initial.page, after_cursor: "fork" };
    }
    vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce(initial);
    for (let part = 0; part < count; part++) {
      vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({
        ...page(11 + part),
        events: [{
          event: "model_request", chat_id: "a", turn_id: "forked", request_id: `r${part}`, run_id: "run",
          sequence: part, phase: "completed",
        }],
        page: { ...page(11 + part).page, record_range: { turn: 0, start: 25 + part, end: 26 + part } },
      });
    }
    if (count) {
      vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({
        ...page(15), events: [completion],
        page: { ...page(15).page, after_cursor: "fork", record_range: { turn: 0, start: 29, end: 30 } },
      });
    }
    vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({
      ...page(16), events: [], fork_boundary_event_index: 0,
      page: { before_cursor: "fork", has_more_before: true, after_cursor: null, has_more_after: false },
    });
    const { result } = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.prompts).toHaveLength(2000));
    await act(async () => result.current.jump("u10"));
    await act(async () => result.current.newer());
    expect(result.current.loading, `count=${count}`).toBe(false);
    expect(result.current.window?.hasMoreAfter, `count=${count}`).toBe(false);
    expect(result.current.window?.messages, `count=${count}`).toHaveLength(25);
    expect(result.current.window?.forkBoundaryMessageCount, `count=${count}`).toBe(25);
    const list = render(<ThreadMessages messages={result.current.window!.messages}
      forkBoundaryMessageCount={result.current.window!.forkBoundaryMessageCount} />);
    expect(list.getByText("Forked from history"), `count=${count}`).toBeVisible();
    resetScenario();
  }

  const child = page(10);
  child.page = { ...child.page, record_range: { turn: 1, start: 1, end: 4 } };
  child.events.push({ event: "turn_end", chat_id: "a" });
  const marker: WebuiThreadPersistedPayload = {
    ...page(9), events: [], fork_boundary_event_index: 0,
    page: { ...page(9).page, record_range: { turn: 1, start: 0, end: 1 } },
  };
  let finish!: (body: WebuiThreadPersistedPayload) => void;
  vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce(child).mockResolvedValueOnce(marker)
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const { result } = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
  await waitFor(() => expect(result.current.prompts).toHaveLength(2000));
  await act(async () => result.current.jump("u10"));
  await act(async () => result.current.older());
  expect(result.current.loading).toBe(true);
  expect(result.current.window?.messages.map((message) => message.content)).toEqual(["question 10", "answer"]);
  await act(async () => finish(page(8)));
  expect(result.current.loading).toBe(false);
  expect(result.current.window?.messages.map((message) => message.content)).toEqual(["question 8", "answer", "question 10", "answer"]);
  expect(result.current.window?.forkBoundaryMessageCount).toBe(2);
  const list = render(<ThreadMessages messages={result.current.window!.messages}
    forkBoundaryMessageCount={result.current.window!.forkBoundaryMessageCount} />);
  expect(list.getByText("Forked from history")).toBeVisible();
});

it("preserves trace detail expansions, readable navigation across empty pages, and rejects replaced sessions", async () => {
  for (const fragment of [false, true]) {
    const ref = "1.history-aaaaaaaaaaaaaaaaaaaa";
    const initial = page(10);
    initial.events.splice(1, 0, {
      event: "message", chat_id: "a", projection_id: "trace", kind: "progress",
      text: "exec(…)", trace_detail: { ref, bytes: 40_000, traceCount: 1 },
    });
    const bookkeeping: WebuiThreadPersistedPayload = {
      ...page(11),
      events: [{ event: "model_request", chat_id: "a", request_id: "r1", run_id: "run", sequence: 1, phase: "started" }],
    };
    const ready: WebuiThreadPersistedPayload = {
      ...page(12),
      events: [{ event: "message", chat_id: "a", projection_id: "continuation", text: "continued answer" }],
    };
    if (fragment) {
      initial.page = { ...initial.page, record_range: { turn: 0, start: 0, end: 3 } };
      bookkeeping.page = { ...bookkeeping.page, record_range: { turn: 0, start: 3, end: 4 } };
      ready.page = { ...ready.page, record_range: { turn: 0, start: 4, end: 5 } };
    }
    vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce(initial);
    const { result } = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.prompts).toHaveLength(2000));
    await act(async () => result.current.jump("u10"));
    let finishBookkeeping!: (body: WebuiThreadPersistedPayload) => void;
    let finishContent!: (body: WebuiThreadPersistedPayload) => void;
    vi.mocked(api.fetchWebuiThread)
      .mockImplementationOnce(() => new Promise((resolve) => { finishBookkeeping = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishContent = resolve; }));
    act(() => result.current.newer());
    const details = projectThreadEvents([{
      event: "message", chat_id: "a", projection_id: "trace", kind: "progress",
      text: 'exec({"command":"echo historical"})',
    }]);
    await act(async () => finishBookkeeping(bookkeeping));
    expect(result.current.loading, `fragment=${fragment}`).toBe(true);
    expect(api.fetchWebuiThread).toHaveBeenLastCalledWith("test", "a", expect.objectContaining({ after: "12" }));
    await act(async () => {
      result.current.expandTraceDetail(ref, details);
      finishContent(ready);
    });
    expect(result.current.loading, `fragment=${fragment}`).toBe(false);
    const contents = result.current.window!.messages.map((message) => message.content);
    expect(contents, `fragment=${fragment}`).toContain("continued answer");
    expect(contents, `fragment=${fragment}`).toContain('exec({"command":"echo historical"})');
    resetScenario();
  }

  for (const outcome of ["exhausted", "error"] as const) {
    const { result } = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.prompts).toHaveLength(2000));
    await act(async () => result.current.jump("u10"));
    const original = result.current.window!.messages;
    for (let cursor = 9; cursor >= 6; cursor--) {
      vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({ ...page(cursor), events: [] });
    }
    if (outcome === "error") vi.mocked(api.fetchWebuiThread).mockRejectedValueOnce(new Error("offline"));
    else vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({ ...page(0), events: [] });
    await act(async () => result.current.older());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.window!.messages, outcome).toEqual(original);
    if (outcome === "error") {
      expect(result.current.error).toBe("offline");
      vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce(page(5));
      await act(async () => result.current.retry());
      expect(api.fetchWebuiThread).toHaveBeenLastCalledWith("test", "a", expect.objectContaining({ before: "6" }));
      expect(result.current.window!.messages.map((row) => row.content)).toContain("question 5");
    } else expect(result.current.window?.hasMoreBefore).toBe(false);
    resetScenario();
  }

  vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({ ...page(10), page: { ...page(10).page, history_generation: "old" } });
  const replaced = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
  await waitFor(() => expect(replaced.result.current.prompts).toHaveLength(2000));
  await act(async () => replaced.result.current.jump("u10"));
  vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce({ ...page(11), page: { ...page(11).page, history_generation: "new" } });
  await act(async () => replaced.result.current.newer());
  expect(replaced.result.current.error).toBe("History changed; select the message again");
  expect(replaced.result.current.window?.messages.map((message) => message.content)).toEqual(["question 10", "answer"]);
});

it("deduplicates pending boundary loads, tracks retries and cancellation, and supersedes stale jumps", async () => {
  for (const operation of ["older", "newer"] as const) {
    const { result } = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.prompts).toHaveLength(2000));
    await act(async () => result.current.jump("u10"));
    let finish!: (body: WebuiThreadPersistedPayload) => void;
    vi.mocked(api.fetchWebuiThread).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const load = result.current[operation];
    act(() => {
      load();
      load();
    });
    expect(api.fetchWebuiThread, operation).toHaveBeenCalledTimes(2);
    const options = vi.mocked(api.fetchWebuiThread).mock.lastCall?.[2];
    if (typeof options !== "object") throw new Error("expected page options");
    expect(options.signal?.aborted, operation).toBe(false);
    expect(result.current.loading, operation).toBe(true);
    await act(async () => finish(page(operation === "older" ? 9 : 11)));
    expect(result.current.loading, operation).toBe(false);
    expect(result.current.window?.messages, operation).toHaveLength(4);
    resetScenario();
  }

  const superseded = renderHook(({ key }) => usePromptHistory(key, 1, latest), {
    wrapper: wrapper(), initialProps: { key: "a" },
  });
  await waitFor(() => expect(superseded.result.current.prompts).toHaveLength(2000));
  await act(async () => superseded.result.current.jump("u10"));
  vi.mocked(api.fetchWebuiThread).mockRejectedValueOnce(new Error("offline"));
  await act(async () => superseded.result.current.jump("u20"));
  expect(superseded.result.current.error).toBe("offline");
  expect(superseded.result.current.window?.userMessageOffset).toBe(10);
  await act(async () => superseded.result.current.retry());
  expect(superseded.result.current.window?.userMessageOffset).toBe(20);
  let resolveJump!: (body: WebuiThreadPersistedPayload) => void;
  vi.mocked(api.fetchWebuiThread).mockImplementationOnce(() => new Promise((done) => { resolveJump = done; }));
  act(() => superseded.result.current.jump("u30"));
  await act(async () => superseded.result.current.jump("u40"));
  await act(async () => resolveJump(page(30)));
  expect(superseded.result.current.window?.userMessageOffset).toBe(40);
  vi.mocked(api.fetchWebuiThread).mockImplementationOnce(() => new Promise((done) => { resolveJump = done; }));
  act(() => superseded.result.current.jump("u50"));
  superseded.rerender({ key: "b" });
  await act(async () => resolveJump(page(50)));
  expect(superseded.result.current.window).toBeNull();
  expect(superseded.result.current.loading).toBe(false);
  resetScenario();

  for (const history of [false, true]) {
    const viewport = createRef<ThreadViewportHandle>();
    function Conversation() {
      const navigation = usePromptHistory("a", 1, latest);
      return <ThreadViewport ref={viewport} messages={latest} navigation={navigation} isStreaming={false} />;
    }
    render(<Conversation />, { wrapper: wrapper() });
    await waitFor(() => expect(screen.getByTestId("prompt-rail-scroll")).toBeInTheDocument());
    if (history) {
      await act(async () => viewport.current?.jumpToUserPrompt("u10"));
    }
    const visibleNum = history ? 10 : 1999;
    const body = within(screen.getByTestId("thread-message-region"));
    expect(body.getByText(`question ${visibleNum}`), `history=${history}`).toBeInTheDocument();
    let finish!: (body: WebuiThreadPersistedPayload) => void;
    vi.mocked(api.fetchWebuiThread).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    act(() => viewport.current?.jumpToUserPrompt("u20"));
    const options = vi.mocked(api.fetchWebuiThread).mock.lastCall?.[2];
    if (typeof options !== "object") throw new Error("expected history read");
    act(() => viewport.current?.jumpToUserPrompt(`u${visibleNum}`));
    await act(async () => finish(page(20)));
    expect(body.getByText(`question ${visibleNum}`), `history=${history}`).toBeInTheDocument();
    expect(body.queryByText("question 20"), `history=${history}`).not.toBeInTheDocument();
    expect(options.signal?.aborted, `history=${history}`).toBe(true);
    resetScenario();
  }

  const ops = renderHook(() => usePromptHistory("a", 1, latest), { wrapper: wrapper() });
  await waitFor(() => expect(ops.result.current.prompts).toHaveLength(2000));
  let finishJump!: (body: WebuiThreadPersistedPayload) => void;
  vi.mocked(api.fetchWebuiThread).mockImplementationOnce(() => new Promise((resolve) => { finishJump = resolve; }));
  act(() => ops.result.current.jump("u10"));
  expect(ops.result.current.operation).toBe("jump");
  expect(ops.result.current.loading).toBe(true);
  await act(async () => finishJump(page(10)));
  expect(ops.result.current.operation).toBeNull();
  for (const operation of ["older", "newer"] as const) {
    vi.mocked(api.fetchWebuiThread).mockRejectedValueOnce(new Error("offline"));
    await act(async () => ops.result.current[operation]());
    expect(ops.result.current.operation, operation).toBe(operation);
    expect(ops.result.current.error, operation).toBe("offline");
    await act(async () => ops.result.current.retry());
    expect(ops.result.current.operation, operation).toBeNull();
    expect(ops.result.current.error, operation).toBeNull();
  }
  act(() => ops.result.current.cancel());
  expect(ops.result.current.operation).toBeNull();
});

it("reuses the directory across streaming updates and merges legacy, transport, and input-ID prompts", async () => {
  vi.mocked(api.fetchPromptIndex).mockResolvedValue({ prompts: [] });
  const legacy = renderHook(({ messages }) => usePromptHistory("a", 1, messages), {
    wrapper: wrapper(), initialProps: { messages: latest },
  });
  await waitFor(() => expect(legacy.result.current.prompts[0]?.id).toBe("u1999"));
  legacy.rerender({ messages: [...latest, { id: "live-user", role: "user", content: "new question", createdAt: 2001 }] });
  expect(legacy.result.current.prompts.map((prompt) => prompt.id)).toEqual(["u1999", "live-user"]);
  act(() => legacy.result.current.jump("live-user"));
  expect(api.fetchWebuiThread).not.toHaveBeenCalled();
  resetScenario();

  const user: UIMessage = { id: "live", role: "user", content: "new question", createdAt: 2001 };
  const stable = renderHook(({ version, messages }) => usePromptHistory("a", version, messages), {
    wrapper: wrapper(), initialProps: { version: 1, messages: [...latest, user] },
  });
  await waitFor(() => expect(stable.result.current.prompts).toHaveLength(2001));
  const anchors = stable.result.current.prompts;
  for (let chunk = 0; chunk < 100; chunk++) {
    stable.rerender({ version: 1, messages: [...latest, user, { id: "answer", role: "assistant", content: String(chunk), createdAt: 2002 }] });
    expect(stable.result.current.prompts).toBe(anchors);
  }
  expect(api.fetchPromptIndex).toHaveBeenCalledTimes(1);
  stable.rerender({ version: 2, messages: [...latest, user] });
  await waitFor(() => expect(api.fetchPromptIndex).toHaveBeenCalledTimes(2));
  expect(api.fetchPromptIndex).toHaveBeenLastCalledWith("test", "a", expect.any(AbortSignal), { prompts: index, revision: "first" });
  expect(stable.result.current.prompts).toBe(anchors);
  resetScenario();

  const recovered = [
    { id: "old", preview: "older", answerPreview: "", createdAt: 1000, cursor: "0", turnId: "old-input" },
    { id: "persisted", preview: "same", answerPreview: "answer", createdAt: 0, cursor: "1", turnId: "input" },
  ];
  vi.mocked(api.fetchPromptIndex).mockResolvedValue({ prompts: recovered, revision: "recovered" });
  const transportUsers: UIMessage[] = [
    { id: "optimistic", role: "user", content: "same", createdAt: 2000, turnId: "input" },
    { id: "distinct", role: "user", content: "same", createdAt: 3000, turnId: "other-input" },
  ];
  const merged = renderHook(({ key, version }) => usePromptHistory(key, version, transportUsers), {
    wrapper: wrapper(), initialProps: { key: "a", version: 1 },
  });
  await waitFor(() => expect(merged.result.current.prompts.map((prompt) => prompt.id)).toEqual(["old", "persisted", "distinct"]));
  vi.mocked(api.fetchWebuiThread).mockResolvedValue({
    schemaVersion: 3, projection: "events",
    events: [
      { event: "user_message", chat_id: "a", text: "same", starts_turn: true, projection_id: "persisted", turn_id: "input", created_at_ms: 0 },
      { event: "message", chat_id: "a", text: "answer", projection_id: "answer" },
    ],
  });
  await act(async () => merged.result.current.jump("persisted"));
  expect(merged.result.current.target?.id).toBe("persisted");
  expect(merged.result.current.window?.messages[0].createdAt).toBe(0);
  merged.rerender({ key: "a", version: 2 });
  await waitFor(() => expect(api.fetchPromptIndex).toHaveBeenCalledTimes(2));
  expect(merged.result.current.prompts.map((prompt) => prompt.id)).toEqual(["old", "persisted", "distinct"]);
  merged.rerender({ key: "b", version: 1 });
  await waitFor(() => expect(api.fetchPromptIndex).toHaveBeenCalledTimes(3));
  expect(merged.result.current.prompts.map((prompt) => prompt.id)).toEqual(["old", "persisted", "distinct"]);
  expect(merged.result.current.window).toBeNull();
  expect(merged.result.current.target).toBeNull();
  resetScenario();

  vi.mocked(api.fetchPromptIndex).mockResolvedValue({ prompts: [], revision: "empty" });
  const inputUsers: UIMessage[] = [
    { id: "local-original", inputId: "user:original", role: "user", content: "same", createdAt: 1 },
    { id: "local-session", inputId: "session-message:received", role: "user", content: "same", createdAt: 2 },
  ];
  const byInput = renderHook(({ messages, version }) => usePromptHistory("a", version, messages), {
    wrapper: wrapper(), initialProps: { messages: inputUsers, version: 1 },
  });
  await waitFor(() => expect(byInput.result.current.prompts).toHaveLength(2));
  const messages: UIMessage[] = [
    ...inputUsers,
    { id: "original-answer", role: "assistant", content: "Original answer", createdAt: 3, responseInputIds: ["user:original"] },
  ];
  byInput.rerender({ messages, version: 1 });
  expect(byInput.result.current.prompts.map((prompt) => prompt.answerPreview)).toEqual(["Original answer", ""]);
  messages.push({ id: "session-answer", role: "assistant", content: "Session answer", createdAt: 4, responseInputIds: ["session-message:received"] });
  byInput.rerender({ messages: [...messages], version: 1 });
  expect(byInput.result.current.prompts.map((prompt) => prompt.answerPreview)).toEqual(["Original answer", "Session answer"]);
  const persisted = byInput.result.current.prompts.map((prompt, i) => ({
    ...prompt, id: `persisted-${i}`, cursor: String(i), turnId: `execution-${i}`,
  }));
  vi.mocked(api.fetchPromptIndex).mockResolvedValue({ prompts: persisted, revision: "persisted" });
  byInput.rerender({ messages, version: 2 });
  await waitFor(() => expect(byInput.result.current.prompts.map((prompt) => prompt.id)).toEqual(["persisted-0", "persisted-1"]));
  expect(byInput.result.current.prompts.map((prompt) => prompt.answerPreview)).toEqual(["Original answer", "Session answer"]);
});

it("localizes history errors and empty prompt fallback labels in non-English locales", async () => {
  try {
    await act(async () => { await setAppLanguage("zh-CN"); });
    vi.mocked(api.fetchPromptIndex).mockResolvedValueOnce({
      prompts: [{ id: "blank-1", preview: "   ", answerPreview: "", createdAt: 1, cursor: "0", turnId: "turn-blank-1" }],
      revision: "localized",
    });
    const { result } = renderHook(() => usePromptHistory("a", 1, []), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    expect(result.current.prompts[0].label).toBe("第 1 条消息");

    vi.mocked(api.fetchWebuiThread).mockResolvedValueOnce(null);
    await act(async () => result.current.jump("blank-1"));
    expect(result.current.error).toBe("历史记录已不可用");

    const localAnchors = userPromptAnchors([{ id: "u-empty", role: "user", content: "", createdAt: 1 }]);
    expect(localAnchors[0].label).toBe("第 1 条消息");
    expect(localAnchors[0].preview).toBe("第 1 条消息");
  } finally {
    await act(async () => { await setAppLanguage("en"); });
  }
});
