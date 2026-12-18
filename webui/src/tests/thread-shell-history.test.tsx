import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ThreadShell } from "@/components/thread/ThreadShell";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { ThreadTranscript } from "@/lib/thread-transcript";
import type { ThreadProjectionEvent } from "@/lib/types";
import { canonicalThreadPayload } from "./thread-test-payload";
import { makeClient, wrap, session, resetThreadSubtest, setupThreadShell } from "./thread-shell-fixtures";
import {
  transcriptFromSimpleMessages,
  streamedThreadPayload,
  httpJson,
  type StreamedFixtureRow,
} from "./thread-shell-payloads";

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("keeps repeated guidance order and newer live output with stable raw-turn and session-message sources", async () => {
    for (const guidanceIdentity of ["raw-turn", "session-message"] as const) {
      const client = makeClient();
      const chatId = "completed-guidance-new-tail";
      const turnId = "completed-guided-turn";
      const guidanceRows = ["guidance-input", "repeated-guidance-input"].map((id): StreamedFixtureRow => ({
        role: "user", content: "supplemental guidance", startsTurn: false, activeTurnId: turnId,
        ...(guidanceIdentity === "raw-turn"
          ? { turnId: id }
          : { sessionMessage: { message_id: id, session: { id: "guidance-session", name: "Guidance" } } }),
      }));
      let historyCalls = 0;
      let resolveRefresh!: (response: ReturnType<typeof httpJson>) => void;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (!String(input).includes(`websocket%3A${chatId}/webui-thread`)) {
          return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
        }
        historyCalls += 1;
        if (historyCalls === 1) return Promise.resolve(httpJson({
          ...streamedThreadPayload(chatId, [{ role: "user", content: "guided question", turnId }]),
          has_pending_tool_calls: true,
        }));
        return new Promise<ReturnType<typeof httpJson>>((resolve) => { resolveRefresh = resolve; });
      }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Guided turn" onToggleSidebar={() => {}} />));
      await screen.findByText("guided question");
      act(() => {
        client._emitChat(chatId, {
          event: "goal_status", chat_id: chatId, status: "running", started_at: 1_700, turn_id: turnId,
        });
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, text: "first partial segment", turn_id: turnId,
          turn_seq: 2, stream_id: "guided-first-answer",
        });
      });
      await screen.findByText("first partial segment");
      act(() => {
        client._emitChat(chatId, {
          event: "stream_end", chat_id: chatId, turn_id: turnId, resuming: true,
          turn_seq: 3, stream_id: "guided-first-answer", text: "first partial segment",
        });
        for (const event of streamedThreadPayload(chatId, guidanceRows).events) client._emitChat(chatId, event);
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, turn_id: turnId, text: "last partial segment",
          turn_seq: 4, stream_id: "guided-last-answer",
        });
      });
      await screen.findByText("last partial segment");
      act(() => client._emitSessionUpdate(chatId, "thread"));
      await waitFor(() => expect(historyCalls).toBe(2));
      act(() => client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: turnId, turn_seq: 6 }));
      fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "new local question" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      const newerTurnId = client.sendMessage.mock.calls[0]?.[3]?.turnId;
      expect(newerTurnId).toBeTruthy();
      act(() => {
        client._emitChat(chatId, {
          event: "goal_status", chat_id: chatId, status: "running", started_at: 2_000, turn_id: newerTurnId,
        });
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, turn_id: newerTurnId, text: "newer live reply",
          turn_seq: 2, stream_id: "newer-guidance-answer",
        });
      });
      await screen.findByText("newer live reply");
      await act(async () => resolveRefresh(httpJson({
        ...streamedThreadPayload(chatId, [
          { role: "user", content: "guided question", turnId },
          { role: "assistant", content: "canonical first segment", turnId, streamId: "guided-first-answer" },
          ...guidanceRows,
          { role: "assistant", content: "canonical final segment", turnId, streamId: "guided-last-answer", textSeq: 4, endSeq: 5 },
        ], [turnId]),
        has_pending_tool_calls: false,
      })));
      const first = await screen.findByText("canonical first segment");
      const guidance = screen.getAllByText("supplemental guidance");
      const final = screen.getByText("canonical final segment");
      const newer = screen.getByText("newer live reply");
      expect(guidance).toHaveLength(2);
      expect(first.compareDocumentPosition(guidance[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(guidance[0].compareDocumentPosition(guidance[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(guidance[1].compareDocumentPosition(final) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(final.compareDocumentPosition(newer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByText("first partial segment")).not.toBeInTheDocument();
      expect(screen.queryByText("last partial segment")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      act(() => {
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, turn_id: turnId, text: "obsolete delayed delta",
          turn_seq: 7, stream_id: "guided-last-answer",
        });
        client._emitChat(chatId, {
          event: "delta", chat_id: chatId, turn_id: newerTurnId, text: " continued",
          turn_seq: 3, stream_id: "newer-guidance-answer",
        });
      });
      await screen.findByText("newer live reply continued");
      expect(screen.queryByText(/obsolete delayed delta/)).not.toBeInTheDocument();
      expect(screen.queryByText("newer live reply")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }
  });

  it("keeps canonical completed turns and guidance after an older cached pagination prefix", async () => {
    {
      const client = makeClient();
      const chatId = "completed-window-order";
      const completedTurnId = "completed-cached-turn";
      const unseenTurnId = "other-tab-completed-turn";
      const newerTurnId = "new-local-turn";
      const messageCache = new ThreadMessageCache(() => false);
      const owner = new ThreadTranscript([
        { id: "older-page", role: "assistant", content: "older paginated answer", createdAt: 1 },
      ]);
      const cachedEvents = [
        { event: "user_message", chat_id: chatId, turn_id: completedTurnId, turn_seq: 1, text: "completed question", starts_turn: true },
        { event: "delta", chat_id: chatId, turn_id: completedTurnId, turn_seq: 2, stream_id: "completed-cached-answer", text: "outdated prefix" },
        { event: "user_message", chat_id: chatId, turn_id: newerTurnId, turn_seq: 1, text: "new local question", starts_turn: true },
        { event: "delta", chat_id: chatId, turn_id: newerTurnId, turn_seq: 2, stream_id: "new-local-answer", text: "new local stream" },
      ] satisfies ThreadProjectionEvent[];
      cachedEvents.forEach((event, index) => owner.project(event, { createId: () => `cached-${index}`, now: index + 2 }));
      messageCache.set(`websocket:${chatId}`, owner.save());
      client._emitChat(chatId, {
        event: "goal_status", chat_id: chatId, turn_id: newerTurnId, status: "running", started_at: 2_000,
      });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (!String(input).includes(`websocket%3A${chatId}/webui-thread`)) {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        return httpJson({
          ...streamedThreadPayload(chatId, [
            { role: "user", content: "completed question", turnId: completedTurnId },
            { role: "assistant", content: "completed reply", turnId: completedTurnId, streamId: "completed-cached-answer" },
            { role: "user", content: "other tab question", turnId: unseenTurnId },
            { role: "assistant", content: "other tab completed reply", turnId: unseenTurnId, streamId: "other-tab-answer" },
          ], [completedTurnId, unseenTurnId]),
          has_pending_tool_calls: false,
          completed_turn_ids: [completedTurnId, unseenTurnId],
          page: { before_cursor: "older-page", has_more_before: true, user_message_offset: 25 },
        });
      }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Completed latest window" messageCache={messageCache} onToggleSidebar={() => {}} />));
      const completed = await screen.findByText("completed reply");
      const older = screen.getByText("older paginated answer");
      const other = screen.getByText("other tab completed reply");
      const newer = screen.getByText("new local stream");
      expect(older.compareDocumentPosition(completed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(completed.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(other.compareDocumentPosition(newer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByText("outdated prefix")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      await resetThreadSubtest();
    }

    for (const guidanceIdentity of ["raw-turn", "session-message"] as const) {
      const client = makeClient();
      const chatId = "completed-guidance-paged-prefix";
      const guidanceRow: StreamedFixtureRow = {
        role: "user", content: "continue", startsTurn: false, activeTurnId: "main",
        ...(guidanceIdentity === "raw-turn"
          ? { turnId: "guidance" }
          : { sessionMessage: { message_id: "cached-guidance", session: { id: "guidance-session", name: "Guidance" } } }),
      };
      const messageCache = new ThreadMessageCache(() => false);
      const owner = new ThreadTranscript([
        { id: "old-user", role: "user", content: "continue", createdAt: 1 },
        { id: "old-answer", role: "assistant", content: "older answer", createdAt: 2 },
      ]);
      const cachedEvents = [
        { event: "user_message", chat_id: chatId, turn_id: "main", turn_seq: 1, text: "current question", starts_turn: true },
        { event: "delta", chat_id: chatId, turn_id: "main", turn_seq: 2, stream_id: "main-first-answer", text: "first partial" },
        ...streamedThreadPayload(chatId, [guidanceRow]).events,
        { event: "delta", chat_id: chatId, turn_id: "main", turn_seq: 4, stream_id: "main-last-answer", text: "last partial" },
        { event: "user_message", chat_id: chatId, turn_id: "new", turn_seq: 1, text: "new question", starts_turn: true },
        { event: "delta", chat_id: chatId, turn_id: "new", turn_seq: 2, stream_id: "new-live-answer", text: "new live answer" },
      ] satisfies ThreadProjectionEvent[];
      cachedEvents.forEach((event, index) => owner.project(event, { createId: () => `cached-${index}`, now: index + 3 }));
      messageCache.set(`websocket:${chatId}`, owner.save());
      client._emitChat(chatId, {
        event: "goal_status", chat_id: chatId, turn_id: "new", status: "running", started_at: 2_000,
      });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (!String(input).includes(`websocket%3A${chatId}/webui-thread`)) {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        return httpJson({
          ...streamedThreadPayload(chatId, [
            { role: "user", content: "current question", turnId: "main" },
            { role: "assistant", content: "completed first", turnId: "main", streamId: "main-first-answer" },
            guidanceRow,
            { role: "assistant", content: "completed last", turnId: "main", streamId: "main-last-answer", textSeq: 4, endSeq: 5 },
          ], ["main"]),
          has_pending_tool_calls: false,
          completed_turn_ids: ["main"],
          page: { before_cursor: "older-page", has_more_before: true, user_message_offset: 25 },
        });
      }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Completed paged guidance" messageCache={messageCache} onToggleSidebar={() => {}} />));
      await screen.findByText("completed last");
      const messages = [
        ...screen.getAllByText("continue"),
        ...["older answer", "current question", "completed first", "completed last", "new question", "new live answer"]
          .map((text) => screen.getByText(text)),
      ];
      messages.sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
      expect(messages.map((message) => message.textContent)).toEqual([
        "continue", "older answer", "current question", "completed first",
        "continue", "completed last", "new question", "new live answer",
      ]);
      expect(screen.queryByText("first partial")).not.toBeInTheDocument();
      expect(screen.queryByText("last partial")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      act(() => client._emitChat(chatId, {
        event: "delta", chat_id: chatId, turn_id: "new", text: " continued",
        turn_seq: 3, stream_id: "new-live-answer",
      }));
      await screen.findByText("new live answer continued");
      await resetThreadSubtest();
    }
  });

  it("loads running history without settling active turns and prepends earlier history while preserving the cursor", async () => {
    for (const turnId of ["persisted-turn", "recovery:restored-turn"]) {
      const client = makeClient();
      const chatId = "running-history";
      client._emitChat(chatId, {
        event: "goal_status", chat_id: chatId, status: "running", started_at: 1_700, turn_id: turnId,
      });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes(`websocket%3A${chatId}/webui-thread`)) {
          return httpJson({
            ...streamedThreadPayload(chatId, [
              { role: "user", content: "previous question", turnId: "finished-turn" },
              { role: "assistant", content: "previous answer", turnId: "finished-turn", streamId: "finished-answer" },
              { role: "user", content: "current question", turnId: "persisted-turn" },
              { role: "assistant", content: "saved answer prefix", turnId: "persisted-turn", streamId: "saved-answer" },
            ], ["finished-turn"]),
            completed_turn_ids: ["finished-turn"],
            has_pending_tool_calls: true,
            active_turn_id: turnId,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Running history" onToggleSidebar={() => {}} />));
      await screen.findByText("previous answer");
      expect(screen.getByText("current question")).toBeInTheDocument();
      expect(screen.getByText("saved answer prefix")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      expect(client.reconcileCanonicalCompletion).not.toHaveBeenCalled();
      expect(client.getRunState(chatId).startedAt).toBe(1_700);
      const input = screen.getByRole("textbox", { name: "Message input" });
      fireEvent.change(input, { target: { value: "queued guidance" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(client.sendMessage).not.toHaveBeenCalled();
      act(() => client._emitChat(chatId, {
        event: "delta", chat_id: chatId, turn_id: turnId, text: "continued",
        turn_seq: 4, stream_id: "continued-answer",
      }));
      await screen.findByText("continued");
      act(() => client._emitChat(chatId, {
        event: "delta", chat_id: chatId, turn_id: turnId, text: " answer",
        turn_seq: 5, stream_id: "continued-answer",
      }));
      await screen.findByText("continued answer");
      expect(screen.getByText("saved answer prefix")).toBeInTheDocument();
      expect(client.sendMessage).not.toHaveBeenCalled();
      await resetThreadSubtest();
    }

    // Prepends earlier history while preserving the active answer cursor.
    const client = makeClient();
    const chatId = "running-paged-history";
    const turnId = "current-turn";
    client._emitChat(chatId, {
      event: "goal_status", chat_id: chatId, status: "running", started_at: 1_700, turn_id: turnId,
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.includes(`websocket%3A${chatId}/webui-thread`)) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (url.includes("before=")) {
        return httpJson(canonicalThreadPayload({
          schemaVersion: 3,
          messages: [
            { id: "older-user", role: "user", content: "older question", turnId: "older-turn", createdAt: 1 },
            { id: "older-answer", role: "assistant", content: "older answer", turnId: "older-turn", createdAt: 2 },
          ],
          has_pending_tool_calls: false,
          completed_turn_ids: ["older-turn"],
          page: { before_cursor: null, has_more_before: false, user_message_offset: 0 },
        }));
      }
      return httpJson({
        ...transcriptFromSimpleMessages([{ role: "user", content: "current question", turnId }]),
        has_pending_tool_calls: true,
        active_turn_id: turnId,
        completed_turn_ids: [],
        page: { before_cursor: "older-page", has_more_before: true, user_message_offset: 1 },
      });
    }));
    const { container } = render(wrap(client, <ThreadShell session={session(chatId)} title="Running paged history" onToggleSidebar={() => {}} />));
    await screen.findByText("current question");
    act(() => client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: turnId, text: "live answer" }));
    await screen.findByText("live answer");
    fireEvent.wheel(container.querySelector(".thread-message-viewport")!, { deltaY: -100 });
    const older = await screen.findByText("older answer");
    const current = screen.getByText("current question");
    expect(older.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("live answer")).toBeInTheDocument();
    expect(client.reconcileCanonicalCompletion).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    act(() => client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: turnId, text: " continued" }));
    await screen.findByText("live answer continued");
    expect(screen.getAllByText("older answer")).toHaveLength(1);
  });

  it("atomically publishes older-page rows and loading completion across visible, hidden, empty, and failed pages", async () => {
    const cases = [
      { name: "visible rows after a hidden command prefix", rows: [
        { role: "user" as const, content: "/model hidden", turnId: "webui-system:model" },
        { role: "assistant" as const, content: "hidden model response", turnId: "webui-system:model" },
        { role: "user" as const, content: "older question", turnId: "older-turn" },
        { role: "assistant" as const, content: "older answer", turnId: "older-turn" },
      ], expectVisible: true, error: false },
      { name: "a page containing only hidden command rows", rows: [
        { role: "user" as const, content: "/model hidden", turnId: "webui-system:model" },
        { role: "assistant" as const, content: "hidden model response", turnId: "webui-system:model" },
      ], expectVisible: false, error: false },
      { name: "an empty successful page", rows: [], expectVisible: false, error: false },
      { name: "a failed page", rows: [], expectVisible: false, error: true },
    ];
    for (const { rows, expectVisible, error } of cases) {
      const client = makeClient();
      const chatId = `older-projection-${expectVisible ? "visible" : "hidden"}`;
      let resolveOlder!: (response: Response) => void;
      let olderReturned = false;
      const commits: Array<{ loading: boolean; olderVisible: boolean }> = [];
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (!url.includes(`websocket%3A${chatId}/webui-thread`)) {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        if (url.includes("before=")) {
          return new Promise<Response>((resolve) => { resolveOlder = resolve; });
        }
        return httpJson({
          ...transcriptFromSimpleMessages([{ role: "user", content: "current question", turnId: "current-turn" }]),
          has_pending_tool_calls: expectVisible,
          active_turn_id: expectVisible ? "current-turn" : null,
          completed_turn_ids: [],
          page: { before_cursor: "older-page", has_more_before: true, user_message_offset: 1 },
        });
      }));
      const capture = () => {
        if (!olderReturned) return;
        commits.push({
          loading: document.querySelector('.thread-history-status[data-state="loading"]') !== null,
          olderVisible: document.body.textContent?.includes("older answer") ?? false,
        });
      };
      const { container } = render(wrap(client, <Profiler id="older-history" onRender={capture}>
        <ThreadShell session={session(chatId)} title="Older projection" onToggleSidebar={() => {}} />
      </Profiler>));
      await screen.findByText("current question");
      const scroller = container.querySelector(".thread-message-viewport") as HTMLElement;
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, value: 2400 },
        clientHeight: { configurable: true, value: 600 },
        scrollTop: { configurable: true, writable: true, value: 0 },
      });
      fireEvent.keyDown(scroller, { key: "Home" });
      await waitFor(() => expect(resolveOlder).toBeTypeOf("function"));
      await screen.findByText("Loading earlier messages");
      if (expectVisible) {
        act(() => client._emitChat(chatId, {
          event: "delta", chat_id: chatId, turn_id: "current-turn", text: "live during pagination",
          turn_seq: 2, stream_id: "pagination-answer",
        }));
        await screen.findByText("live during pagination");
      }
      const olderPayload = rows.length > 0
        ? transcriptFromSimpleMessages(rows)
        : { schemaVersion: 3, projection: "events", events: [], page: { before_cursor: null, has_more_before: false } };
      olderReturned = true;
      await act(async () => {
        resolveOlder(error
          ? new Response("History unavailable", { status: 503 })
          : httpJson({ ...olderPayload, page: { before_cursor: null, has_more_before: false } }));
      });
      if (expectVisible) await screen.findByText("older answer");
      await waitFor(() => expect(container.querySelector('.thread-history-status[data-state="loading"]')).toBeNull());
      expect(commits.length).toBeGreaterThan(0);
      expect(commits.at(-1)?.loading).toBe(false);
      if (expectVisible) {
        expect(commits.some((commit) => !commit.loading && !commit.olderVisible)).toBe(false);
        expect(commits.at(-1)?.olderVisible).toBe(true);
      }
      if (error) {
        expect(container.querySelector('.thread-history-status[data-state="error"]')).toBeInTheDocument();
        expect(container.querySelector(".thread-history-slot")).toBeInTheDocument();
      } else {
        expect(container.querySelector(".thread-history-slot")).not.toBeInTheDocument();
      }
      await resetThreadSubtest();
    }
  });
});
