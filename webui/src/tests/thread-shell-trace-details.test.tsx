import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ThreadShell } from "@/components/thread/ThreadShell";
import { ClientProvider } from "@/providers/ClientProvider";
import type { WebuiThreadPersistedPayload } from "@/lib/types";
import { canonicalThreadPayload } from "./thread-test-payload";
import { createStreamClient } from "./stream-client";
import { makeClient, wrap, session, resetThreadSubtest, setupThreadShell } from "./thread-shell-fixtures";
import { httpJson } from "./thread-shell-payloads";

function traceDetailThread(
  deferred: boolean,
  answer: string,
  revision?: string,
): WebuiThreadPersistedPayload {
  return canonicalThreadPayload({
    schemaVersion: 3,
    ...(revision ? { revision } : {}),
    messages: [
      {
        id: "trace-shared",
        role: "tool",
        kind: "trace",
        content: deferred ? "exec(…)" : 'exec({"command":"echo full"})',
        traces: [deferred ? "exec(…)" : 'exec({"command":"echo full"})'],
        ...(deferred
          ? {
              traceDetail: {
                ref: "1.history-aaaaaaaaaaaaaaaaaaaa",
                bytes: 40_000,
                traceCount: 1,
              },
            }
          : {}),
        createdAt: 1_000,
      },
      {
        id: "answer-shared",
        role: "assistant",
        content: answer,
        createdAt: 2_000,
      },
    ],
  })!;
}

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("resolves out-of-window exec sessions and surfaces/retries deferred trace-detail request failures", async () => {
    {
      const client = makeClient();
      const id = "012345abcdef";
      const command = { cmd: "bun run test --token secret-value" };
      const sessionArgs = { session_id: id, until_exit: true };
      const events = [
        { event: "message", chat_id: "command-history", projection_id: "initial-exec", kind: "progress",
          text: `exec(${JSON.stringify(command)})`, tool_events: [{ name: "exec", phase: "end", call_id: "exec-1", arguments: command,
            result: `Process running. session_id: ${id}\nRuntime remaining: 100.0s\nElapsed: 1.0s\nInitial wait ended; session remains active.` }] },
        ...Array.from({ length: 150 }, (_, index) => ({ event: "user_message", chat_id: "command-history",
          projection_id: `old-${index}`, text: `older question ${index}`, starts_turn: true })),
        { event: "message", chat_id: "command-history", projection_id: "session-call", kind: "progress",
          text: `exec_session(${JSON.stringify(sessionArgs)})`, tool_events: [{ name: "exec_session", phase: "end",
            call_id: "poll-1", arguments: sessionArgs, result: "Exit code: 0\nElapsed: 2.0s" }] },
        { event: "message", chat_id: "command-history", projection_id: "final-answer", text: "Command answer" },
      ];
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => String(input).includes("/webui-thread")
        ? Promise.resolve(httpJson({ schemaVersion: 3, projection: "events", events }))
        : Promise.resolve({ ok: false, status: 404, json: async () => ({}) })));
      render(wrap(client, <ThreadShell session={session("command-history")} title="Command history" onToggleSidebar={() => {}} />));
      await screen.findByText("Command answer");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      await waitFor(() => {
        const cmd = screen.getByText("bun run test --token ••••");
        expect(cmd.closest("[data-trajectory-command]")).toHaveTextContent(/^\$\s*bun run test --token ••••/);
      });
      expect(document.body).not.toHaveTextContent(id);
      expect(document.body).not.toHaveTextContent("secret-value");
      expect(screen.queryByText("older question 0")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    const client = makeClient();
    let detailCalls = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/webui-thread/trace-detail?")) {
        detailCalls += 1;
        if (detailCalls === 1) {
          return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
        }
        return Promise.resolve(httpJson({
          message_id: "history-aaaaaaaaaaaaaaaaaaaa",
          events: [{
            event: "message",
            chat_id: "trace-detail-retry",
            projection_id: "trace-deferred",
            kind: "progress",
            text: 'exec({"command":"echo full"})',
          }],
        }));
      }
      if (url.includes("websocket%3Atrace-detail-retry/webui-thread")) {
        return Promise.resolve(httpJson({
          schemaVersion: 3,
          messages: [
            {
              id: "trace-deferred",
              role: "tool",
              kind: "trace",
              content: "exec(…)",
              traces: ["exec(…)"],
              traceDetail: {
                ref: "1.history-aaaaaaaaaaaaaaaaaaaa",
                bytes: 40_000,
                traceCount: 1,
              },
              createdAt: 1_000,
            },
            { id: "answer", role: "assistant", content: "done", createdAt: 2_000 },
          ],
        }));
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(wrap(
      client,
      <ThreadShell
        session={session("trace-detail-retry")}
        title="Trace detail retry"
        onToggleSidebar={() => {}}
      />,
    ));

    await screen.findByText("done");
    const activity = screen.getByRole("button", { name: /^Worked/ });
    fireEvent.click(activity);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load details",
    );
    expect(detailCalls).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(detailCalls).toBe(2));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    await waitFor(() => expect(document.body).toHaveTextContent("echo full"));

    fireEvent.click(screen.getByRole("button", { name: /Collapse activity/ }));
    fireEvent.click(activity);
    await act(async () => Promise.resolve());
    expect(detailCalls).toBe(2);
  });

  it("hydrates deferred activity in independently paged navigation windows for normal and fragment pages", async () => {
    for (const fragment of [false, true]) {
      const client = makeClient();
      const id = "012345abcdef";
      let detailCalls = 0;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/prompts")) return Promise.resolve(httpJson({ prompts: [{
          id: "old-user", preview: "Old question", answerPreview: "old answer", createdAt: 1,
          cursor: "0", turnId: "old-turn",
        }] }));
        if (url.includes("/trace-detail?")) {
          detailCalls += 1;
          return Promise.resolve(httpJson({
            message_id: "history-aaaaaaaaaaaaaaaaaaaa", events: [{
              event: "message", chat_id: "trace-navigation", projection_id: "old-trace", kind: "progress",
              text: 'exec({"command":"echo historical"})',
              tool_events: [{ name: "exec", phase: "end", call_id: "navigation-exec",
                arguments: { command: "echo historical" },
                result: `Process running. session_id: ${id}\nRuntime remaining: 100.0s\nElapsed: 1.0s\nInitial wait ended; session remains active.` }],
            }],
          }));
        }
        if (url.includes("after=0")) return Promise.resolve(httpJson({
          schemaVersion: 3, projection: "events", events: [
            { event: "user_message", chat_id: "trace-navigation", projection_id: "old-user", text: "Old question", starts_turn: true },
            { event: "message", chat_id: "trace-navigation", projection_id: "old-trace", kind: "progress", text: "exec(…)",
              trace_detail: { ref: "1.history-aaaaaaaaaaaaaaaaaaaa", bytes: 40_000, traceCount: 1 } },
            { event: "message", chat_id: "trace-navigation", projection_id: "old-check", kind: "progress",
              text: `exec_session({"session_id":"${id}"})`,
              tool_events: [{ name: "exec_session", phase: "end", call_id: "navigation-check",
                arguments: { session_id: id }, result: "Exit code: 0\nElapsed: 2.0s" }] },
            { event: "message", chat_id: "trace-navigation", projection_id: "old-answer", text: "old answer" },
          ], page: { user_message_offset: 0, has_more_before: false, has_more_after: true, after_cursor: "1",
            ...(fragment ? { history_generation: "generation-a", record_range: { turn: 0, start: 0, end: 4 } } : {}) },
        }));
        if (url.includes("/webui-thread")) return Promise.resolve(httpJson({
          schemaVersion: 3, messages: [{ id: "latest-answer", role: "assistant", content: "latest answer", createdAt: 100 }],
        }));
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      render(wrap(client, <ThreadShell session={session("trace-navigation")} title="Trace navigation" onToggleSidebar={() => {}} />,
        null, "tok", ["webui.prompt-navigation.v1"]));
      await screen.findByText("latest answer");
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
      const navDialog = await screen.findByRole("dialog");
      fireEvent.click(within(navDialog).getByRole("option", { name: "Jump to message: Old question" }));
      await screen.findByText("old answer");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      await waitFor(() => {
        const cmd = screen.getByText("echo historical");
        expect(cmd.closest("[data-trajectory-command]"), String(fragment)).toHaveTextContent(/^\$\s*echo historical/);
      });
      expect(detailCalls, String(fragment)).toBe(1);
      expect(document.body, String(fragment)).not.toHaveTextContent(id);
      fireEvent.click(screen.getByRole("button", { name: "Scroll to bottom" }));
      await screen.findByText("latest answer");
      expect(screen.queryByText("old answer"), String(fragment)).not.toBeInTheDocument();
      await resetThreadSubtest();
    }
  });

  it("isolates deferred trace-detail reads and failures across history invalidations, returns, and session switches", async () => {
    // Does not hydrate a replacement history with a late trace from the retired generation.
    {
      const { client, receive } = createStreamClient();
      let resolveOld!: (value: Response) => void;
      const oldDetail = new Promise<Response>((resolve) => { resolveOld = resolve; });
      const detail = (text: string) => httpJson({ message_id: "history-aaaaaaaaaaaaaaaaaaaa", events: [
        { event: "message", chat_id: "trace-replaced", projection_id: "trace-shared", kind: "progress", text: `exec({"command":"echo ${text}"})` },
      ] }) as Response;
      const readDetail = vi.fn().mockReturnValueOnce(oldDetail).mockResolvedValue(detail("current details"));
      const oldThread = traceDetailThread(true, "old answer");
      const newThread = traceDetailThread(true, "replacement answer");
      let thread = oldThread;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (String(input).includes("/trace-detail?")) return readDetail();
        if (String(input).includes("/webui-thread")) return Promise.resolve(httpJson(thread));
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      render(<ClientProvider client={client} token="tok">
        <ThreadShell session={session("trace-replaced")} title="Trace replacement" onToggleSidebar={() => {}} />
      </ClientProvider>);
      await screen.findByText("old answer");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      await waitFor(() => expect(readDetail).toHaveBeenCalled());
      thread = newThread;
      act(() => receive({ event: "history_invalidated", chat_id: "trace-replaced" }));
      await screen.findByText("replacement answer");
      await act(async () => resolveOld(detail("obsolete suffix")));
      expect(screen.getByText("replacement answer")).toBeVisible();
      expect(document.body).not.toHaveTextContent("obsolete suffix");
      if (!screen.queryByRole("button", { name: /Collapse activity/ })) {
        fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      }
      await waitFor(() => expect(document.body).toHaveTextContent("current details"));
      expect(document.body).not.toHaveTextContent("obsolete suffix");
      await resetThreadSubtest();
    }

    // Starts a fresh trace-detail read after leaving and returning to the same chat.
    {
      const client = makeClient();
      let resolveOld!: (response: Response) => void;
      const oldRequest = new Promise<Response>((resolve) => { resolveOld = resolve; });
      let detailCalls = 0;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/webui-thread/trace-detail?")) {
          detailCalls += 1;
          if (detailCalls === 1) return oldRequest;
          return Promise.resolve(httpJson({ message_id: "history-aaaaaaaaaaaaaaaaaaaa", events: [{
            event: "message", chat_id: "detail-return-a", projection_id: "trace-shared", kind: "progress",
            text: 'exec({"command":"echo fresh"})',
          }] }));
        }
        if (url.includes("websocket%3Adetail-return-a/webui-thread")) return Promise.resolve(httpJson(traceDetailThread(true, "answer-a")));
        if (url.includes("websocket%3Adetail-return-b/webui-thread")) return Promise.resolve(httpJson(traceDetailThread(false, "answer-b")));
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      const view = (chatId: string) => wrap(client,
        <ThreadShell session={session(chatId)} title="Detail return" onToggleSidebar={() => {}} />);
      const { rerender } = render(view("detail-return-a"));
      await screen.findByText("answer-a");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      await waitFor(() => expect(detailCalls).toBe(1));
      rerender(view("detail-return-b"));
      await screen.findByText("answer-b");
      rerender(view("detail-return-a"));
      await screen.findByText("answer-a");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      await waitFor(() => expect(detailCalls).toBe(2));
      await waitFor(() => expect(document.body).toHaveTextContent("echo fresh"));
      await act(async () => resolveOld(httpJson({ message_id: "history-aaaaaaaaaaaaaaaaaaaa", events: [{
        event: "message", chat_id: "detail-return-a", projection_id: "trace-shared", kind: "progress",
        text: 'exec({"command":"echo stale"})',
      }] })));
      expect(document.body).not.toHaveTextContent("echo stale");
      await resetThreadSubtest();
    }

    // Ignores a deferred trace-detail failure after switching sessions.
    {
      const client = makeClient();
      const detailUrls: string[] = [];
      let rejectDetail!: (reason: Error) => void;
      const pendingDetail = new Promise<Response>((_resolve, reject) => { rejectDetail = reject; });
      const cachedB = traceDetailThread(false, "done-b", "rev-b");
      client.threadCache.set("websocket:trace-failure-b", cachedB);
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/webui-thread/trace-detail?")) {
          detailUrls.push(url);
          return pendingDetail;
        }
        if (url.includes("websocket%3Atrace-failure-a/webui-thread")) {
          return Promise.resolve(httpJson(traceDetailThread(true, "done-a")));
        }
        if (url.includes("websocket%3Atrace-failure-b/webui-thread")) {
          return Promise.resolve(httpJson(cachedB));
        }
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      const view = (chatId: string) => wrap(client,
        <ThreadShell session={session(chatId)} title={`Trace ${chatId}`} onToggleSidebar={() => {}} />);
      const { rerender } = render(view("trace-failure-a"));
      await screen.findByText("done-a");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      rerender(view("trace-failure-b"));
      await screen.findByText("done-b");
      await act(async () => rejectDetail(new Error("late failure")));
      expect(detailUrls).toHaveLength(1);
      expect(detailUrls[0]).toContain("websocket%3Atrace-failure-a");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Does not carry a visible trace-detail failure into a cached session.
    const client = makeClient();
    const detailUrls: string[] = [];
    const cachedB = traceDetailThread(false, "cached-b", "rev-visible-b");
    client.threadCache.set("websocket:visible-failure-b", cachedB);
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/webui-thread/trace-detail?")) {
        detailUrls.push(url);
        return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
      }
      if (url.includes("websocket%3Avisible-failure-a/webui-thread")) {
        return Promise.resolve(httpJson(traceDetailThread(true, "failed-a")));
      }
      if (url.includes("websocket%3Avisible-failure-b/webui-thread")) {
        return Promise.resolve(httpJson(cachedB));
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    }));
    const view = (chatId: string) => wrap(client,
      <ThreadShell session={session(chatId)} title={`Trace ${chatId}`} onToggleSidebar={() => {}} />);
    const { rerender } = render(view("visible-failure-a"));
    await screen.findByText("failed-a");
    fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    rerender(view("visible-failure-b"));
    await screen.findByText("cached-b");
    expect(detailUrls).toHaveLength(1);
    expect(detailUrls[0]).toContain("websocket%3Avisible-failure-a");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
