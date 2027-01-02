import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { useContext, useState, type ComponentProps, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentActivityCluster } from "@/components/thread/AgentActivityCluster";
import { DiffViewportContext } from "@/components/thread/activity/DiffViewportContext";
import { SubagentTaskDock } from "@/components/thread/SubagentTaskDock";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import { SubagentTasksContext, type SubagentTasksContextValue } from "@/components/thread/subagent-tasks-context";
import { SubagentTasksHost } from "@/components/thread/SubagentTasks";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ToastProvider, ThreadToastViewport } from "@/components/ui/toast";
import { ThreadVisibilityContext } from "@/hooks/useThreadVisibility";
import { DEFAULT_LOCAL_PREFS, LOCAL_PREFS_STORAGE_KEY, writeLocalPreferences } from "@/lib/local-preferences";
import { resolveParentSession } from "@/lib/subagent-tasks";
import { createSubagentTaskStore } from "@/lib/subagent-task-store";
import { WebuiThreadCache } from "@/lib/webui-thread-cache";
import { formatToolCallTrace } from "@/lib/tool-traces";
import type { SubagentTaskSnapshot, ToolProgressEvent } from "@/lib/types";

vi.mock("@/components/thread/activity/DiffSyntaxHighlight", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/thread/activity/DiffSyntaxHighlight")>();
  return {
    ...actual,
    DiffSyntaxHighlight: (props: Parameters<typeof actual.DiffSyntaxHighlight>[0]) => {
      const viewport = useContext(DiffViewportContext);
      const boundToPanel = Boolean(viewport?.scroller.current?.classList.contains("subagent-panel-scroll"));
      return (
        <div data-testid="subagent-diff-viewport-probe" data-bound-to-panel={String(boundToPanel)}>
          <actual.PlainDiffLines diff={props.diff} lineLimit={props.lineLimit} />
        </div>
      );
    },
  };
});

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

function SubagentTasksProvider({
  children,
  ...props
}: Omit<ComponentProps<typeof SubagentTasksHost>, "onContextChange"> & { children: ReactNode }) {
  const [value, setValue] = useState<SubagentTasksContextValue | null>(null);
  return (
    <SubagentTasksContext.Provider value={value}>
      {children}
      <SubagentTasksHost {...props} onContextChange={setValue} />
    </SubagentTasksContext.Provider>
  );
}

describe("SubagentTaskDock and SubagentTasksHost", () => {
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
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
    expect(taskButton.querySelector(".loading-ring-arc")).toBeInTheDocument();
    await user.click(taskButton);

    const panel = await screen.findByRole("complementary", { name: "Audit config" });
    await waitFor(() => expect(within(panel).getByText("Config looks clean.")).toBeInTheDocument());
    expect(within(panel).getByTestId("subagent-open-as-chat")).toBeInTheDocument();
    const stop = within(panel).getByRole("button", { name: "Stop Audit config" });
    expect(stop.querySelector('[data-action-icon="stop"][data-active]')).toBeInTheDocument();
    expect(stop.querySelector('[data-action-icon="ring"][data-active] .loading-ring-arc')).toBeInTheDocument();
    expect(within(panel).getByText("Audit config").parentElement?.querySelector(".loading-ring-arc")).toBeNull();

    expect(within(panel).getByTestId("subagent-promote-hint")).toHaveTextContent(
      "Sending a reply opens this subtask as its own topic.",
    );
    const replyBox = within(panel).getByRole("textbox", { name: "Reply and open as topic" });
    expect(replyBox).toHaveAttribute("placeholder", "Reply and open as topic");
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

    await user.click(await screen.findByRole("button", { name: /^Audit config/ }));
    const promotedPanel = await screen.findByRole("complementary", { name: "Audit config" });
    expect(within(promotedPanel).queryByRole("button", { name: "Stop Audit config" })).toBeNull();
    expect(within(promotedPanel).getByText("Audit config").parentElement?.querySelector(".loading-ring-arc")).toBeInTheDocument();
    expect(within(promotedPanel).getByTestId("subagent-promote-hint")).toHaveTextContent(
      "Sending a reply switches to this topic.",
    );
    const replyBox2 = within(promotedPanel).getByRole("textbox", { name: "Reply in this topic" });
    fireEvent.change(replyBox2, { target: { value: "And Kyoto too" } });
    fireEvent.keyDown(replyBox2, { key: "Enter" });
    await waitFor(() => expect(onOpenPromotedChat).toHaveBeenCalledTimes(2));
    expect(requestMutation).toHaveBeenCalledTimes(1);
  });

  it("promotes and opens full chat directly from the panel header button without sending a message", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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

    await user.click(await screen.findByRole("button", { name: /^Audit config/ }));
    const promotedPanel = await screen.findByRole("complementary", { name: "Audit config" });
    await user.click(within(promotedPanel).getByRole("button", { name: "Open in chat" }));
    await waitFor(() => expect(onOpenPromotedChat).toHaveBeenCalledTimes(2));
    expect(onOpenPromotedChat).toHaveBeenLastCalledWith("websocket:task-1", undefined, expect.any(Function));
    expect(requestMutation).toHaveBeenCalledTimes(1);
  });

  it("refreshes tasks on session_updated(subagents) and reports stop errors via Toast", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
    expect(failedRow).not.toHaveTextContent("Beijing Forecast");
    expect(failedRow).not.toHaveTextContent("38s");
    expect(within(failedRow).queryByRole("button")).not.toBeInTheDocument();

    expect(succeededRow).toHaveTextContent("Beijing Forecast");
    expect(succeededRow).toHaveTextContent("38s");
    expect(within(succeededRow).getByRole("button")).toBeInTheDocument();
  });

  it("binds DiffViewportContext to .subagent-panel-scroll, forwards file preview and deferred trace loading, and restores focus on Escape", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const onOpenFilePreview = vi.fn();
    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, fileEditDisplayMode: "diff" });
    const traceMessageId = "history-0123456789abcdef0123";
    const traceRef = `4.${traceMessageId}`;
    const task = makeTask({
      task_id: "task-sheet-1",
      session_key: "websocket:task-sheet-1",
      title: "Refactor diff engine",
      state: "done",
      completed_at: 113,
      elapsed_seconds: 13,
    });
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/subagents")) return jsonResponse({ tasks: [task] });
      if (url.endsWith("/subagents/task-sheet-1/webui-thread")) {
        return jsonResponse({
          schemaVersion: 3,
          sessionKey: "websocket:task-sheet-1",
          projection: "events",
          revision: "rev-1",
          events: [
            {
              chat_id: "task-sheet-1",
              turn_id: "subagent:task-sheet-1",
              event: "user_message",
              turn_phase: "user",
              starts_turn: true,
              text: "Refactor diff engine",
              created_at_ms: 100_000,
            },
            {
              chat_id: "task-sheet-1",
              turn_id: "subagent:task-sheet-1",
              event: "message",
              turn_phase: "activity",
              kind: "progress",
              text: "",
              trace_detail: { ref: traceRef, bytes: 42_000, traceCount: 1 },
              created_at_ms: 100_500,
            },
            {
              chat_id: "task-sheet-1",
              turn_id: "subagent:task-sheet-1",
              event: "file_edit",
              turn_phase: "activity",
              edits: [{
                call_id: "e1",
                tool: "edit_file",
                path: "src/diff/engine.ts",
                absolute_path: "/repo/src/diff/engine.ts",
                phase: "end",
                added: 1,
                deleted: 1,
                approximate: false,
                status: "done",
                diff: {
                  format: "unified",
                  context: 3,
                  truncated: false,
                  text: "--- a/src/diff/engine.ts\n+++ b/src/diff/engine.ts\n@@ -1 +1 @@\n-old\n+new",
                },
              }],
              created_at_ms: 101_000,
            },
          ],
          page: { has_more_before: false, user_message_offset: 0 },
        });
      }
      if (url.includes(`/subagents/task-sheet-1/webui-thread/trace-detail?ref=${encodeURIComponent(traceRef)}`)) {
        return jsonResponse({
          message_id: traceMessageId,
          events: [{
            chat_id: "task-sheet-1",
            turn_id: "subagent:task-sheet-1",
            event: "message",
            turn_phase: "activity",
            kind: "progress",
            text: 'grep({"pattern":"DiffViewportContext"})',
            created_at_ms: 100_500,
          }],
        });
      }
      return jsonResponse({}, 404);
    });

    const events: ToolProgressEvent[] = [{
      call_id: "call-sub-sheet",
      name: "subagent",
      arguments: { action: "create", label: "Refactor diff engine", task: "Refactor diff engine" },
      phase: "end",
      result: "Started subagent (id: task-sheet-1)",
    }];

    try {
      render(
        <TooltipProvider>
          <ToastProvider scopeKey="websocket:parent-1">
            <ThreadToastViewport />
            <ThreadVisibilityContext.Provider value={true}>
              <SubagentTasksProvider
                client={client}
                token="tok"
                sessionKey="websocket:parent-1"
                enabled
                historyEnabled
                onOpenFilePreview={onOpenFilePreview}
              >
                <AgentActivityCluster
                  messages={[{
                    id: "t-parent-sub",
                    role: "tool",
                    kind: "trace",
                    content: formatToolCallTrace(events[0])!,
                    traces: [formatToolCallTrace(events[0])!],
                    toolEvents: events,
                    createdAt: 1000,
                  }]}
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

      const triggerBtn = await screen.findByRole("button", { name: /Refactor diff engine/ });
      expect(triggerBtn).toHaveAttribute("data-subagent-surface", "trajectory");
      await user.click(triggerBtn);

      const panel = await screen.findByRole("complementary", { name: "Refactor diff engine" });
      await waitFor(() => {
        expect(within(panel).getByTestId("subagent-diff-viewport-probe")).toHaveAttribute("data-bound-to-panel", "true");
      });

      const openFileBtn = within(panel).getByRole("button", { name: /Open file src\/diff\/engine\.ts/ });
      await user.click(openFileBtn);
      expect(onOpenFilePreview).toHaveBeenCalledWith("/repo/src/diff/engine.ts");

      const subClusterBtn = within(panel).getByRole("button", { name: /^Worked/ });
      await user.click(subClusterBtn);
      await waitFor(() => {
        expect(within(panel).getByText(/DiffViewportContext/)).toBeInTheDocument();
      });

      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByRole("complementary", { name: "Refactor diff engine" })).not.toBeInTheDocument();
      });
      await waitFor(() => expect(triggerBtn).toHaveFocus());
    } finally {
      writeLocalPreferences(DEFAULT_LOCAL_PREFS);
      localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY);
    }
  });

  it("bounds SubagentTaskDock below top chrome, caps inline result Markdown with logical margins, keeps failed dock visible, and omits legacy standalone SubagentTaskResults cards", async () => {
    const runningTask1 = makeTask({
      task_id: "task-dock-1",
      session_key: "websocket:task-dock-1",
      title: "Verify schema parity",
      state: "running",
    });
    const runningTask2 = makeTask({
      task_id: "task-dock-2",
      session_key: "websocket:task-dock-2",
      title: "Audit indexes",
      state: "running",
    });
    const failedTask = makeTask({
      task_id: "task-dock-1",
      session_key: "websocket:task-dock-1",
      title: "Verify schema parity",
      state: "error",
      completed_at: 105,
      elapsed_seconds: 5,
      error: "Shard 2 mismatch",
    });
    const doneWithLongResult = makeTask({
      task_id: "task-dock-2",
      session_key: "websocket:task-dock-2",
      title: "Audit indexes",
      state: "done",
      completed_at: 106,
      elapsed_seconds: 6,
      result: "Line 1\n\nLine 2\n\nLine 3\n\nLine 4\n\nLine 5\n\nLine 6",
    });
    const orphanDoneTask = makeTask({
      task_id: "task-orphan-1",
      session_key: "websocket:task-orphan-1",
      title: "Orphan audit",
      origin_turn_id: "turn-2",
      state: "done",
      completed_at: 108,
      elapsed_seconds: 8,
    });
    let currentTasks: SubagentTaskSnapshot[] = [runningTask1, runningTask2, orphanDoneTask];
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).endsWith("/subagents")) return jsonResponse({ tasks: currentTasks });
      return jsonResponse({ events: [], page: { has_more_before: false, user_message_offset: 0 } });
    });

    const { container } = render(
      <TooltipProvider>
        <ToastProvider scopeKey="websocket:parent-1">
          <ThreadVisibilityContext.Provider value={true}>
            <ThreadToastViewport />
            <div data-workspace-topbar="desktop" data-testid="mock-topbar" />
            <SubagentTasksProvider
              client={client}
              sessionKey="websocket:parent-1"
              token="tok"
              enabled
              historyEnabled
              active
            >
              <div className="thread-conversation" data-active-thread="">
                <ThreadMessages
                  messages={[
                    { id: "u1", role: "user", content: "Run shard audit", turnId: "turn-1", createdAt: 1000 },
                    {
                      id: "tr1",
                      role: "tool",
                      kind: "trace",
                      turnId: "turn-1",
                      content: "",
                      traces: [],
                      traceDetail: { ref: "4.tr1", bytes: 12_000, traceCount: 2 },
                      createdAt: 1001,
                    },
                    { id: "u2", role: "user", content: "Orphan check", turnId: "turn-2", createdAt: 2000 },
                  ]}
                  isStreaming={false}
                />
                <div className="thread-composer-stack">
                  <SubagentTaskDock inputKey="prompt-1" />
                  <textarea aria-label="Message" />
                </div>
              </div>
            </SubagentTasksProvider>
          </ThreadVisibilityContext.Provider>
        </ToastProvider>
      </TooltipProvider>,
    );

    expect(await screen.findByTestId("subagent-dock-live")).toHaveTextContent("Running: 2");

    vi.useFakeTimers();
    try {
      currentTasks = [failedTask, doneWithLongResult, orphanDoneTask];
      act(() => {
        for (const listener of sessionListeners) listener("parent-1", "subagents");
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(screen.getByTestId("subagent-dock-attention")).toHaveTextContent("Review needed: 1");
      const toastViewport = document.querySelector<HTMLElement>('[data-toast-viewport="thread"]')!;
      expect(within(toastViewport).getByText("Verify schema parity")).toBeInTheDocument();

      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(screen.getByTestId("subagent-task-dock")).toBeInTheDocument();
      expect(screen.getByTestId("subagent-dock-attention")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }

    const topbar = screen.getByTestId("mock-topbar");
    const dock = screen.getByTestId("subagent-task-dock");
    vi.spyOn(topbar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1024, 52));
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 332, 600, 28));

    fireEvent.click(screen.getByTestId("subagent-task-dock-trigger"));
    const tree = screen.getByTestId("subagent-task-tree");
    expect(parseFloat(tree.style.maxHeight)).toBe(250);

    const errorEl = within(tree).getByText("Shard 2 mismatch");
    expect(errorEl).toHaveClass("ms-[38px]", "pe-3");
    expect(errorEl).not.toHaveClass("ml-[38px]", "pr-3");

    const resultPreview = screen.getByTestId("subagent-task-result-preview");
    expect(resultPreview).toHaveClass("max-h-24", "overflow-y-auto", "pe-3.5");
    expect(resultPreview.parentElement).toHaveClass("ms-[38px]", "pe-2");
    const scrollbar = resultPreview.querySelector('[data-scrollbar="y"]');
    expect(scrollbar).toBeInTheDocument();
    fireEvent.click(scrollbar!);
    expect(screen.queryByRole("complementary", { name: "Audit indexes" })).not.toBeInTheDocument();

    expect(container.querySelector(".activity-shell")).toHaveAttribute("data-state", "error");
    expect(screen.getByTestId("activity-subagent-status")).toHaveTextContent("Review needed: 1");
    expect(screen.getByText("2 subtasks")).toBeInTheDocument();
  });

  it("disables transform transitions on passive content resize after the dock settles open", async () => {
    const callbacks: ResizeObserverCallback[] = [];
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class TestResizeObserver {
      callback: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.callback = cb;
        callbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);

    let resolveOpenAnimation!: () => void;
    const openAnimation = {
      finished: new Promise<void>((resolve) => { resolveOpenAnimation = resolve; }),
    } as unknown as Animation;
    let currentAnimations: Animation[] = [openAnimation];

    try {
      const runningTask = makeTask({ state: "running" });
      vi.mocked(fetch).mockResolvedValue(jsonResponse({ tasks: [runningTask] }));
      const { container } = renderDock();

      const trigger = await screen.findByTestId("subagent-task-dock-trigger");
      const surface = container.querySelector<HTMLElement>(".subagent-task-dock-surface")!;
      surface.getAnimations = () => currentAnimations;

      const contentHost = surface.querySelector<HTMLElement>('[role="region"] > div')!;
      let measuredHeight = 86;
      vi.spyOn(contentHost, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 320, measuredHeight));

      fireEvent.click(trigger);
      expect(surface.style.transform).toBe("translateY(-86px)");
      expect(surface.style.transitionProperty).toBe("");

      await act(async () => {
        currentAnimations = [];
        resolveOpenAnimation();
        await openAnimation.finished;
      });
      expect(surface.style.transitionProperty).toBe("none");

      measuredHeight = 112;
      act(() => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
      });
      expect(surface.style.transform).toBe("translateY(-112px)");
      expect(surface.style.transitionProperty).toBe("none");

      const closeAnimation = {
        finished: new Promise<void>(() => {}),
      } as unknown as Animation;
      currentAnimations = [closeAnimation];
      fireEvent.click(trigger);
      expect(surface.style.transform).toBe("translateY(0px)");
      expect(surface.style.transitionProperty).toBe("");
    } finally {
      vi.stubGlobal("ResizeObserver", OriginalResizeObserver);
    }
  });

  it("keeps completed subagent dock accessible past 4 seconds until explicitly dismissed", async () => {
    const runningTask = makeTask({ task_id: "task-keep", session_key: "websocket:task-keep", title: "Summarize logs", state: "running" });
    const doneTask = makeTask({
      task_id: "task-keep",
      session_key: "websocket:task-keep",
      title: "Summarize logs",
      state: "done",
      completed_at: 109,
      elapsed_seconds: 9,
      result: "All checks passed.",
    });
    let currentTasks: SubagentTaskSnapshot[] = [runningTask];
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).endsWith("/subagents")) return jsonResponse({ tasks: currentTasks });
      return jsonResponse({ events: [], page: { has_more_before: false, user_message_offset: 0 } });
    });

    renderDock();
    expect(await screen.findByTestId("subagent-dock-live")).toHaveTextContent("Running: 1");
    expect(screen.queryByTestId("subagent-dock-dismiss")).not.toBeInTheDocument();

    vi.useFakeTimers();
    try {
      currentTasks = [doneTask];
      act(() => {
        for (const listener of sessionListeners) listener("parent-1", "subagents");
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(screen.getByTestId("subagent-dock-completed")).toHaveTextContent("Completed: 1");
      expect(screen.getByTestId("subagent-dock-dismiss")).toBeInTheDocument();

      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.getByTestId("subagent-task-dock")).toBeInTheDocument();
      expect(screen.getByTestId("subagent-dock-completed")).toHaveTextContent("Completed: 1");
    } finally {
      vi.useRealTimers();
    }

    fireEvent.click(screen.getByTestId("subagent-task-dock-trigger"));
    expect(screen.getByTestId("subagent-task-tree")).toBeVisible();
    fireEvent.click(screen.getByTestId("subagent-task-dock-trigger"));
    expect(screen.getByTestId("subagent-task-dock")).toBeInTheDocument();

    const dismissButton = screen.getByTestId("subagent-dock-dismiss");
    dismissButton.focus();
    fireEvent.click(dismissButton);
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });
});
