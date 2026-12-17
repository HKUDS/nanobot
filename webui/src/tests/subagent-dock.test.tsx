import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentActivityCluster } from "@/components/thread/AgentActivityCluster";
import { SubagentTaskDock } from "@/components/thread/SubagentTaskDock";
import { SubagentTasksProvider } from "@/components/thread/SubagentTasks";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ToastProvider, ThreadToastViewport } from "@/components/ui/toast";
import { ThreadVisibilityContext } from "@/hooks/useThreadVisibility";
import { resolveParentSession } from "@/lib/subagent-tasks";
import { createSubagentTaskStore } from "@/lib/subagent-task-store";
import { WebuiThreadCache } from "@/lib/webui-thread-cache";
import { formatToolCallTrace } from "@/lib/tool-traces";
import type { SubagentTaskSnapshot, ToolProgressEvent } from "@/lib/types";

function makeTask(overrides: Partial<SubagentTaskSnapshot> = {}): SubagentTaskSnapshot {
  return {
    task_id: "task-1",
    session_key: "websocket:task-1",
    parent_session_key: "websocket:parent-1",
    title: "Audit config",
    task_description: "Inspect configuration values",
    model_preset: null,
    state: "running",
    promoted: false,
    revision: 1,
    origin_turn_id: "turn-1",
    origin_message_id: null,
    created_at: 100,
    completed_at: null,
    elapsed_seconds: 3,
    result: null,
    stop_reason: null,
    error: null,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("SubagentTaskDock and SubagentTasksProvider", () => {
  const sessionListeners = new Set<(chatId: string, scope: string) => void>();
  const statusListeners = new Set<(status: "connecting" | "open" | "closed") => void>();
  const requestMutation = vi.fn();
  const host = {
    requestMutation,
    onSessionUpdate: (fn: (chatId: string, scope: string) => void) => {
      sessionListeners.add(fn);
      return () => { sessionListeners.delete(fn); };
    },
    onStatus: (fn: (status: "connecting" | "open" | "closed") => void) => {
      statusListeners.add(fn);
      return () => { statusListeners.delete(fn); };
    },
  };
  const client = {
    ...host,
    subagentTasks: createSubagentTaskStore(host),
    threadCache: new WebuiThreadCache(),
  };

  beforeEach(() => {
    sessionListeners.clear();
    statusListeners.clear();
    requestMutation.mockReset();
    client.subagentTasks = createSubagentTaskStore(host);
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("retires a running task when it falls outside the next completed history window", async () => {
    const recent = Array.from({ length: 20 }, (_, i) => makeTask({
      task_id: `completed-${i}`, state: "done", created_at: 101 + i, completed_at: 130,
    }));
    const fetch = vi.mocked(globalThis.fetch);
    fetch.mockResolvedValueOnce(jsonResponse({ tasks: [makeTask(), ...recent] }))
      .mockResolvedValueOnce(jsonResponse({ tasks: recent }));
    const view = client.subagentTasks.view("websocket:parent-1", "token", true);
    const unsubscribe = view.subscribe(() => {});
    try {
      view.setReady(true);
      await waitFor(() => expect(view.getSnapshot().tasks).toHaveLength(21));
      for (const notify of sessionListeners) notify("parent-1", "subagents");
      await waitFor(() => expect(view.getSnapshot().tasks.map(t => t.task_id)).toEqual(recent.map(t => t.task_id)));
    } finally {
      unsubscribe();
    }
  });

  function renderDock({
    historyEnabled = true,
    onOpenPromotedChat,
  }: {
    historyEnabled?: boolean;
    onOpenPromotedChat?: (
      sessionKey: string,
      initialMessage?: { content: string; images?: unknown; options?: unknown },
      beforeNavigate?: () => void,
    ) => Promise<void> | void;
  } = {}) {
    return render(
      <ToastProvider scopeKey="websocket:parent-1">
        <ThreadToastViewport />
        <ThreadVisibilityContext.Provider value={true}>
          <SubagentTasksProvider
            client={client}
            sessionKey="websocket:parent-1"
            token="tok"
            enabled={true}
            historyEnabled={historyEnabled}
            active={true}
            onOpenPromotedChat={onOpenPromotedChat}
          >
            <div className="thread-conversation">
              <div className="thread-composer-stack">
                <SubagentTaskDock inputKey="prompt-1" />
                <textarea aria-label="Message" />
              </div>
            </div>
          </SubagentTasksProvider>
        </ThreadVisibilityContext.Provider>
      </ToastProvider>,
    );
  }

  it("opens the glass drawer, replays subagent thread in Sheet, and promotes automatically when sending a reply", async () => {
    const user = userEvent.setup();
    const onOpenPromotedChat = vi.fn((_key, _msg, beforeNavigate) => {
      beforeNavigate?.();
    });
    const runningTask = makeTask({ state: "running", promoted: false });

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/subagents")) return jsonResponse({ tasks: [runningTask] });
      if (url.endsWith("/subagents/task-1/webui-thread")) {
        return jsonResponse({
          schemaVersion: 3,
          sessionKey: "websocket:task-1",
          projection: "events",
          revision: "rev-1",
          events: [
            {
              chat_id: "task-1",
              turn_id: "subagent:task-1",
              event: "user_message",
              turn_phase: "user",
              starts_turn: true,
              text: "Inspect configuration values",
              created_at_ms: 100_000,
            },
            {
              chat_id: "task-1",
              turn_id: "subagent:task-1",
              event: "message",
              turn_phase: "answer",
              text: "Config looks clean.",
              created_at_ms: 102_000,
            },
          ],
          page: { has_more_before: false, user_message_offset: 0 },
        });
      }
      return jsonResponse({}, 404);
    });

    requestMutation.mockResolvedValueOnce({
      chat_id: "task-1",
      session_key: "websocket:task-1",
      parent_session_key: "websocket:parent-1",
      task: makeTask({ state: "running", promoted: true, revision: 2 }),
    });

    renderDock({ onOpenPromotedChat });

    const trigger = await screen.findByTestId("subagent-task-dock-trigger");
    await user.click(trigger);

    const taskButton = await screen.findByRole("button", { name: /^Audit config/ });
    await user.click(taskButton);

    const panel = await screen.findByRole("complementary", { name: "Audit config" });
    await waitFor(() => expect(within(panel).getByText("Config looks clean.")).toBeInTheDocument());
    expect(within(panel).getByTestId("subagent-open-as-chat")).toBeInTheDocument();

    const replyBox = within(panel).getByRole("textbox");
    fireEvent.change(replyBox, { target: { value: "Also check Osaka weather" } });
    fireEvent.keyDown(replyBox, { key: "Enter" });

    await waitFor(() => expect(requestMutation).toHaveBeenCalledWith(
      "subagent.promote",
      { session_key: "websocket:parent-1", task_id: "task-1" },
      20_000,
    ));
    await waitFor(() => expect(onOpenPromotedChat).toHaveBeenCalledWith(
      "websocket:task-1",
      expect.objectContaining({ content: "Also check Osaka weather" }),
      expect.any(Function),
    ));
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Audit config" })).not.toBeInTheDocument());

    // After promotion, sending again navigates directly without calling subagent.promote a second time.
    await user.click(await screen.findByRole("button", { name: /^Audit config/ }));
    const promotedPanel = await screen.findByRole("complementary", { name: "Audit config" });
    const replyBox2 = within(promotedPanel).getByRole("textbox");
    fireEvent.change(replyBox2, { target: { value: "And Kyoto too" } });
    fireEvent.keyDown(replyBox2, { key: "Enter" });
    await waitFor(() => expect(onOpenPromotedChat).toHaveBeenCalledTimes(2));
    expect(requestMutation).toHaveBeenCalledTimes(1);
  });

  it("promotes and opens full chat directly from the panel header button without sending a message", async () => {
    const user = userEvent.setup();
    const onOpenPromotedChat = vi.fn((_key, _msg, beforeNavigate) => {
      beforeNavigate?.();
    });
    const runningTask = makeTask({ state: "running", promoted: false });

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/subagents")) return jsonResponse({ tasks: [runningTask] });
      if (url.endsWith("/subagents/task-1/webui-thread")) {
        return jsonResponse({
          schemaVersion: 3,
          sessionKey: "websocket:task-1",
          projection: "events",
          revision: "rev-1",
          events: [
            {
              chat_id: "task-1",
              turn_id: "subagent:task-1",
              event: "message",
              turn_phase: "answer",
              text: "Config looks clean.",
              created_at_ms: 102_000,
            },
          ],
          page: { has_more_before: false, user_message_offset: 0 },
        });
      }
      return jsonResponse({}, 404);
    });

    requestMutation.mockResolvedValueOnce({
      chat_id: "task-1",
      session_key: "websocket:task-1",
      parent_session_key: "websocket:parent-1",
      task: makeTask({ state: "running", promoted: true, revision: 2 }),
    });

    renderDock({ onOpenPromotedChat });

    await user.click(await screen.findByTestId("subagent-task-dock-trigger"));
    await user.click(await screen.findByRole("button", { name: /^Audit config/ }));

    const panel = await screen.findByRole("complementary", { name: "Audit config" });
    await user.click(within(panel).getByRole("button", { name: "Open in chat" }));

    await waitFor(() => expect(requestMutation).toHaveBeenCalledWith(
      "subagent.promote",
      { session_key: "websocket:parent-1", task_id: "task-1" },
      20_000,
    ));
    await waitFor(() => expect(onOpenPromotedChat).toHaveBeenCalledWith(
      "websocket:task-1",
      undefined,
      expect.any(Function),
    ));
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Audit config" })).not.toBeInTheDocument());

    // Clicking Open in chat again after promotion opens directly without promoting a second time.
    await user.click(await screen.findByRole("button", { name: /^Audit config/ }));
    const promotedPanel = await screen.findByRole("complementary", { name: "Audit config" });
    await user.click(within(promotedPanel).getByRole("button", { name: "Open in chat" }));
    await waitFor(() => expect(onOpenPromotedChat).toHaveBeenCalledTimes(2));
    expect(onOpenPromotedChat).toHaveBeenLastCalledWith("websocket:task-1", undefined, expect.any(Function));
    expect(requestMutation).toHaveBeenCalledTimes(1);
  });

  it("refreshes tasks on session_updated(subagents) and reports stop errors via Toast", async () => {
    const user = userEvent.setup();
    let tasks: SubagentTaskSnapshot[] = [];
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).endsWith("/subagents")) return jsonResponse({ tasks });
      return jsonResponse({ events: [], has_more_before: false, user_message_offset: 0 });
    });
    requestMutation.mockRejectedValueOnce(new Error("Gateway busy"));

    renderDock();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();

    tasks = [makeTask({ task_id: "task-2", session_key: "websocket:task-2", title: "Scan logs" })];
    for (const listener of sessionListeners) listener("parent-1", "subagents");

    const trigger = await screen.findByTestId("subagent-task-dock-trigger");
    await user.click(trigger);

    await user.click(await screen.findByRole("button", { name: "Stop Scan logs" }));
    expect(await screen.findByText("Could not stop this task.")).toBeInTheDocument();
    expect(screen.getByText("Gateway busy")).toBeInTheDocument();
  });

  it("resolves parent provenance labels cleanly", () => {
    expect(resolveParentSession(null, null)).toBeNull();
    expect(resolveParentSession(
      { parentSessionKey: "websocket:p1", parentHandle: "main" },
      { handle: { name: "main" }, title: "Main chat" },
    )).toEqual({ key: "websocket:p1", label: "@main", navigable: true });
    expect(resolveParentSession(
      { parentSessionKey: "websocket:p1", parentHandle: "main" },
      null,
    )).toEqual({ key: "websocket:p1", label: "@main", navigable: false });
    expect(resolveParentSession(
      { parentSessionKey: "websocket:p1", parentHandle: null },
      { handle: null, title: "Main chat" },
    )).toEqual({ key: "websocket:p1", label: "Main chat", navigable: true });
  });

  it("does not bind a failed subagent(create) trajectory row without task_id to a retried task with the same prompt", async () => {
    const prompt = "Check Beijing weather right now";
    const retriedTask = makeTask({
      task_id: "task-retry-1",
      session_key: "websocket:task-retry-1",
      title: "Beijing Forecast",
      task_description: prompt,
      state: "done",
      completed_at: 138,
      elapsed_seconds: 38,
    });
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).endsWith("/subagents")) return jsonResponse({ tasks: [retriedTask] });
      return jsonResponse({ events: [], has_more_before: false, user_message_offset: 0 });
    });

    const events: ToolProgressEvent[] = [
      {
        call_id: "c-fail",
        name: "subagent",
        arguments: { action: "create", task: prompt, model_preset: "weather", wait: true },
        phase: "error",
        error: "Error: model_preset 'weather' not found.",
      },
      {
        call_id: "c-ok",
        name: "subagent",
        arguments: { action: "create", task: prompt, wait: true },
        phase: "end",
        result: "Sunny -6.9C",
      },
    ];
    const traces = events.map((event) => formatToolCallTrace(event)!).filter(Boolean);

    render(
      <TooltipProvider>
        <ToastProvider>
          <ThreadVisibilityContext.Provider value={true}>
            <SubagentTasksProvider
              client={client}
              token="tok"
              sessionKey="websocket:parent-1"
              enabled
              historyEnabled
            >
              <AgentActivityCluster
                messages={[
                  {
                    id: "t-retry",
                    role: "tool",
                    kind: "trace",
                    content: traces.at(-1) ?? "",
                    traces,
                    toolEvents: events,
                    createdAt: 1000,
                  },
                ]}
                isTurnStreaming={false}
                hasBodyBelow
                expanded
                onExpandedChange={() => {}}
              />
            </SubagentTasksProvider>
          </ThreadVisibilityContext.Provider>
        </ToastProvider>
      </TooltipProvider>,
    );

    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getAllByTestId("trajectory-subagent-row")).toHaveLength(2));

    const [failedRow, succeededRow] = screen.getAllByTestId("trajectory-subagent-row");
    // The failed create call must not adopt the retried task's title, 38s duration, or click button.
    expect(failedRow).not.toHaveTextContent("Beijing Forecast");
    expect(failedRow).not.toHaveTextContent("38s");
    expect(within(failedRow).queryByRole("button")).not.toBeInTheDocument();

    // The retried call matches cleanly and stays interactive.
    expect(succeededRow).toHaveTextContent("Beijing Forecast");
    expect(succeededRow).toHaveTextContent("38s");
    expect(within(succeededRow).getByRole("button")).toBeInTheDocument();
  });
});
