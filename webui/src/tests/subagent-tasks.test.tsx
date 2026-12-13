import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { preloadMarkdownText } from "@/components/MarkdownText";
import { SubagentTasksProvider } from "@/components/thread/SubagentTasks";
import { SubagentTaskDock } from "@/components/thread/SubagentTaskDock";
import { SubagentThreadMessages } from "@/components/thread/SubagentTaskResults";
import { buildDisplayUnits, unitKeysForDisplay } from "@/components/thread/ThreadMessages";
import { ThreadVisibilityContext } from "@/hooks/useThreadVisibility";
import { setAppLanguage } from "@/i18n";
import { DEFAULT_LOCAL_PREFS, LOCAL_PREFS_STORAGE_KEY, writeLocalPreferences } from "@/lib/local-preferences";
import { latestSubagentInputKey } from "@/lib/subagent-tasks";
import type { ConnectionStatus, InboundEvent, SubagentTaskSnapshot, UIMessage } from "@/lib/types";

const requestMutation = vi.fn();
const chatHandlers = new Map<string, Set<(event: InboundEvent) => void>>();
const statusHandlers = new Set<(status: ConnectionStatus) => void>();
const client = {
  requestMutation,
  onChat: vi.fn((chatId: string, handler: (event: InboundEvent) => void) => {
    const handlers = chatHandlers.get(chatId) ?? new Set();
    chatHandlers.set(chatId, handlers);
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  }),
  onStatus: vi.fn((handler: (status: ConnectionStatus) => void) => {
    statusHandlers.add(handler);
    handler("open");
    return () => { statusHandlers.delete(handler); };
  }),
};
function emitTask(snapshot: SubagentTaskSnapshot, chatId = "a") {
  act(() => { chatHandlers.get(chatId)?.forEach((handler) => handler({ event: "subagent_task", chat_id: chatId, task: snapshot })); });
}
const messages: UIMessage[] = [
  { id: "prompt-a", role: "user", content: "Inspect config", turnId: "turn-a", createdAt: 100_000 },
  { id: "answer-a", role: "assistant", content: "Main answer", turnId: "turn-a", createdAt: 101_000 },
];

function task(overrides: Partial<SubagentTaskSnapshot> = {}): SubagentTaskSnapshot {
  return {
    task_id: "task-1", revision: 1, label: "Config check", task_description: "Check configuration values",
    state: "running", phase: "awaiting_model", elapsed_seconds: 2, iteration: 1,
    tool_events: [], usage: null, result: null, partial: false,
    stop_reason: null, error: null, origin_turn_id: "turn-a", origin_message_id: null,
    created_at: 100, completed_at: null, ...overrides,
  };
}
function response(tasks: SubagentTaskSnapshot[]): Response {
  return new Response(JSON.stringify({ tasks }), { headers: { "content-type": "application/json" } });
}
function childThread(answer: string, active = true): Response {
  return new Response(JSON.stringify({ schemaVersion: 3, projection: "events", active_turn_id: active ? "child-turn" : null,
    events: [
      { event: "user_message", chat_id: "task-1", starts_turn: true, projection_id: "child-prompt", turn_id: "child-turn", text: "Inspect configuration in the child session", created_at_ms: 100000 },
      { event: "message", chat_id: "task-1", projection_id: "child-tool", turn_id: "child-turn", kind: "tool_hint", text: 'read_file({"path":"config.py"})',
        tool_events: [{ call_id: "read-1", name: "read_file", arguments: { path: "config.py" }, phase: "end", result: "configuration values" }] },
      { event: "message", chat_id: "task-1", projection_id: "child-answer", turn_id: "child-turn", text: answer },
    ],
  }), { headers: { "content-type": "application/json" } });
}
interface LayoutOptions {
  enabled?: boolean;
  liveEvents?: boolean;
  historyEnabled?: boolean;
  sessionKey?: string;
  visible?: boolean;
  active?: boolean;
  inputKey?: string | null;
  threadMessages?: UIMessage[];
  onOpenPromotedChat?: (chatId: string) => void;
}
function layout({ enabled = true, liveEvents = true, historyEnabled = false, sessionKey = "websocket:a", visible = true, active = true, inputKey = null, threadMessages = messages, onOpenPromotedChat }: LayoutOptions = {}) {
  return <ThreadVisibilityContext.Provider value={visible}>
    <SubagentTasksProvider client={client} sessionKey={sessionKey} token="tok" enabled={enabled} liveEvents={liveEvents} historyEnabled={historyEnabled} active={active}
      onOpenPromotedChat={onOpenPromotedChat}
      turnIds={[...new Set(threadMessages.flatMap(message => message.role === "user" && message.turnId ? [message.turnId] : []))]}>
      <div data-testid="messages"><SubagentThreadMessages messages={threadMessages} /></div>
      <div data-testid="composer" className="thread-composer-stack"><SubagentTaskDock inputKey={inputKey ?? latestSubagentInputKey(threadMessages)} /><textarea aria-label="Message" /></div>
    </SubagentTasksProvider>
  </ThreadVisibilityContext.Provider>;
}
async function openTaskList(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByTestId("subagent-task-dock-trigger"));
  return screen.getByTestId("subagent-task-tree");
}
async function openArchive(user: ReturnType<typeof userEvent.setup>) {
  const archive = await within(screen.getByTestId("messages")).findByRole("region", { name: "Subtasks" });
  const summary = within(archive).getByRole("button", { name: /Subtasks/ });
  if (summary.getAttribute("aria-expanded") !== "true") await user.click(summary);
  return archive;
}
function taskIds(container: HTMLElement) {
  return [...container.querySelectorAll("[data-subagent-id]")].map(row => row.getAttribute("data-subagent-id"));
}

describe("session-owned task UI", () => {
  async function resetSubagentState() {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY);
    await setAppLanguage("en");
    requestMutation.mockReset();
    client.onChat.mockClear();
    client.onStatus.mockClear();
    chatHandlers.clear();
    statusHandlers.clear();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => response([task()])));
  }

  beforeEach(resetSubagentState);
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY); });

  it("separates active composer dock from terminal archive, manages tab order, and removes finished siblings", async () => {
    const older = Array.from({ length: 40 }, (_, index) => task({
      task_id: `older-${index}`, label: `Archived check ${index}`, created_at: index + 1,
      state: "done", completed_at: 90, result: `Saved finding ${index}`,
    }));
    vi.mocked(fetch).mockImplementation(async () => response([
      ...older, task(),
      task({ task_id: "legacy", label: "Earlier check", created_at: 91, origin_turn_id: null, origin_message_id: "missing-prompt", state: "done", completed_at: 92, result: "Saved result" }),
    ]));
    const user = userEvent.setup();
    render(layout());
    const trigger = await screen.findByTestId("subagent-task-dock-trigger");
    expect(fetch).toHaveBeenCalledWith("/api/sessions/websocket%3Aa/subagents?scope=window&turn_id=turn-a", expect.any(Object));
    expect(screen.getAllByTestId("subagent-task-dock-trigger")).toEqual([trigger]);
    expect(screen.getByTestId("composer")).toContainElement(trigger);
    expect(trigger).toHaveTextContent("Running: 1");
    expect(trigger).not.toHaveTextContent("Completed:");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("subagent-task-tree")).not.toBeInTheDocument();
    expect(screen.getByTestId("messages")).toHaveTextContent("Inspect config");
    expect(screen.getByTestId("messages")).toHaveTextContent("Main answer");
    expect(screen.getByTestId("messages")).not.toHaveTextContent("Config check");
    expect(screen.getByTestId("messages")).not.toHaveTextContent("Saved result");

    const list = await openTaskList(user);
    expect(within(list).getByRole("button", { name: /Config check Running/ })).toBeVisible();
    expect(taskIds(list)).toEqual(["task-1"]);
    expect(within(list).queryByText(/Archived check|Earlier check|Saved finding|Saved result/)).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("subagent-task-tree")).not.toBeInTheDocument();
    const archive = await openArchive(user);
    expect(taskIds(archive)).toEqual(older.map(saved => saved.task_id));
    expect(within(archive).queryByRole("button", { name: /Config check Running/ })).not.toBeInTheDocument();
    expect(taskIds(screen.getByTestId("messages"))).toEqual(older.map(saved => saved.task_id));
    expect(requestMutation).not.toHaveBeenCalled();

    await resetSubagentState();
    render(layout());
    const kbTrigger = await screen.findByTestId("subagent-task-dock-trigger");
    const input = screen.getByRole("textbox", { name: "Message" });
    expect(kbTrigger).toHaveAccessibleName("Subtasks: Running: 1");
    act(() => { kbTrigger.focus(); });
    await user.tab();
    expect(input).toHaveFocus();
    await user.tab({ shift: true });
    expect(kbTrigger).toHaveFocus();
    await user.keyboard("{Enter}");
    const kbList = screen.getByTestId("subagent-task-tree");
    await user.tab();
    expect(within(kbList).getByRole("button", { name: /Config check Running/ })).toHaveFocus();
    await user.click(input);
    await user.type(input, "Keep working in the conversation");
    expect(input).toHaveValue("Keep working in the conversation");
    const cancelComposition = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true });
    fireEvent(input, cancelComposition);
    expect(cancelComposition.defaultPrevented).toBe(false);
    expect(kbTrigger).toHaveAttribute("aria-expanded", "true");
    await user.click(kbTrigger);
    expect(kbTrigger).toHaveFocus();
    expect(screen.queryByTestId("subagent-task-tree")).not.toBeInTheDocument();
    await user.tab();
    expect(input).toHaveFocus();
    expect(requestMutation).not.toHaveBeenCalled();

    await resetSubagentState();
    vi.mocked(fetch).mockImplementation(async () => response([
      task(), task({ task_id: "sibling", label: "Waiting check", state: "queued", created_at: 101 }),
    ]));
    render(layout());
    const sibTrigger = await screen.findByTestId("subagent-task-dock-trigger");
    expect(sibTrigger).toHaveTextContent("Running: 2");
    emitTask(task({ revision: 2, state: "done", completed_at: 102, result: "Verified" }));
    expect(sibTrigger).toHaveTextContent("Running: 1");
    expect(sibTrigger).not.toHaveTextContent("Completed:");
    const sibList = await openTaskList(user);
    expect(taskIds(sibList)).toEqual(["sibling"]);
    expect(within(sibList).getByRole("button", { name: /Waiting check Queued/ })).toBeVisible();
    expect(within(sibList).queryByRole("button", { name: /Config check Completed/ })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(sibTrigger).toHaveFocus());
    const sibArchive = await openArchive(user);
    expect(within(sibArchive).getByRole("button", { name: /Config check Completed/ })).toBeVisible();
    expect(taskIds(sibArchive)).toEqual(["task-1"]);
    expect(requestMutation).not.toHaveBeenCalled();
  });

  it("expires observed terminal feedback after four seconds and pauses expiry during hover, focus, or detail inspection", async () => {
    for (const { state, status, summary, error } of [
      { state: "done", status: "Completed", summary: "Completed: 1", error: null },
      { state: "error", status: "Failed", summary: "Finished: 1", error: "Cannot read the file" },
      { state: "cancelled", status: "Cancelled", summary: "Finished: 1", error: null },
    ] as const) {
      await resetSubagentState();
      vi.useFakeTimers();
      render(layout());
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByTestId("subagent-task-dock-trigger"), state).toHaveTextContent("Running: 1");
      emitTask(task({ revision: 2, state, error, completed_at: 102, result: state === "done" ? "Verified" : null }));
      const trigger = screen.getByTestId("subagent-task-dock-trigger");
      expect(trigger, state).toHaveTextContent(summary);
      if (state !== "done") expect(trigger, state).not.toHaveTextContent("Completed:");
      if (state === "error") expect(trigger, state).toHaveTextContent("Review needed: 1");
      expect(trigger, state).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByTestId("subagent-task-tree"), state).not.toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(3999); });
      expect(trigger, state).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.queryByTestId("subagent-task-dock"), state).not.toBeInTheDocument();
      const archive = screen.getByRole("region", { name: "Subtasks" });
      fireEvent.click(within(archive).getByRole("button", { name: /Subtasks/ }));
      expect(within(archive).getByRole("button", { name: new RegExp(`Config check ${status}`) }), state).toBeVisible();
      expect(fetch, state).toHaveBeenCalledTimes(1);
      expect(requestMutation, state).not.toHaveBeenCalled();
    }

    for (const interaction of ["hover", "focus", "detail"] as const) {
      await resetSubagentState();
      vi.useFakeTimers();
      render(layout());
      await act(async () => { await Promise.resolve(); });
      emitTask(task({ revision: 2, state: "done", completed_at: 102, result: "Verified" }));
      const trigger = screen.getByTestId("subagent-task-dock-trigger");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      if (interaction === "hover") fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
      else if (interaction === "focus") act(() => { trigger.focus(); });
      else {
        const archive = screen.getByRole("region", { name: "Subtasks" });
        fireEvent.click(within(archive).getByRole("button", { name: /Subtasks/ }));
        fireEvent.click(within(archive).getByRole("button", { name: /Config check Completed/ }));
        expect(within(screen.getByRole("dialog", { name: "Config check" })).getByText("Verified"), interaction).toBeVisible();
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      expect(trigger, interaction).toBeInTheDocument();
      if (interaction === "hover") fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
      else if (interaction === "focus") act(() => { screen.getByRole("textbox", { name: "Message" }).focus(); });
      else fireEvent.keyDown(screen.getByRole("dialog", { name: "Config check" }), { key: "Escape" });
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(screen.queryByTestId("subagent-task-dock"), interaction).not.toBeInTheDocument();
      expect(requestMutation, interaction).not.toHaveBeenCalled();
    }
  });

  it("retains open reading rows across completions, reconnects, and new input turns while clearing closed feedback", async () => {
    vi.useFakeTimers();
    render(layout());
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByTestId("subagent-task-dock-trigger"));
    const list = screen.getByTestId("subagent-task-tree");
    const row = within(list).getByRole("button", { name: /Config check Running/ });
    emitTask(task({ revision: 2, state: "done", completed_at: 102, result: "Verified" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(list).toBeVisible();
    expect(within(list).getByRole("button", { name: /Config check Completed/ })).toBe(row);
    emitTask(task({ task_id: "sibling", label: "Follow-up check", state: "queued", created_at: 103 }));
    expect(taskIds(list)).toEqual(["task-1", "sibling"]);
    expect(within(list).getByRole("button", { name: /Follow-up check Queued/ })).toBeVisible();
    emitTask(task({ task_id: "sibling", revision: 2, label: "Follow-up check", state: "cancelled", created_at: 103, completed_at: 104 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(within(list).getByRole("button", { name: /Config check Completed/ })).toBe(row);
    expect(within(list).getByRole("button", { name: /Follow-up check Cancelled/ })).toBeVisible();
    fireEvent.keyDown(list, { key: "Escape" });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.queryByTestId("subagent-task-tree")).not.toBeInTheDocument();
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
    const archive = screen.getByRole("region", { name: "Subtasks" });
    fireEvent.click(within(archive).getByRole("button", { name: /Subtasks/ }));
    expect(taskIds(archive)).toEqual(["task-1", "sibling"]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(requestMutation).not.toHaveBeenCalled();

    await resetSubagentState();
    const user = userEvent.setup();
    vi.mocked(fetch).mockImplementation(async () => response([task({ created_at: 102 })]));
    render(layout());
    const reconnectList = await openTaskList(user);
    const reconnectRow = within(reconnectList).getByRole("button", { name: /Config check Running/ });
    vi.mocked(fetch).mockImplementation(async () => response([
      task({ task_id: "earlier", label: "Earlier check", created_at: 100 }), task({ created_at: 102 }),
    ]));
    fireEvent(window, new Event("focus"));
    await within(reconnectList).findByRole("button", { name: /Earlier check Running/ });
    expect(taskIds(reconnectList)).toEqual(["task-1", "earlier"]);
    expect(within(reconnectList).getByRole("button", { name: /Config check Running/ })).toBe(reconnectRow);

    await resetSubagentState();
    const replayView = render(layout());
    await screen.findByTestId("subagent-task-dock-trigger");
    emitTask(task({ revision: 2, state: "done", completed_at: 102, result: "Verified" }));
    expect(screen.getByTestId("subagent-task-dock-trigger")).toHaveTextContent("Completed: 1");
    replayView.rerender(layout({ threadMessages: [{ ...messages[0], id: "canonical-input" }, messages[1]] }));
    expect(screen.getByTestId("subagent-task-dock-trigger")).toHaveTextContent("Completed: 1");

    await resetSubagentState();
    vi.mocked(fetch).mockImplementation(async () => response([
      task(), task({ task_id: "cross-turn", label: "Cross-turn check", state: "stopping", created_at: 101 }),
      task({ task_id: "old", label: "Old check", state: "cancelled", created_at: 90, completed_at: 91 }),
    ]));
    const turnView = render(layout({ inputKey: "prompt-a" }));
    const turnList = await openTaskList(user);
    const crossTurn = within(turnList).getByRole("button", { name: /Cross-turn check Stopping/ });
    expect(taskIds(turnList)).toEqual(["task-1", "cross-turn"]);
    emitTask(task({ revision: 2, state: "done", completed_at: 102, result: "Earlier finding" }));
    expect(within(turnList).getByRole("button", { name: /Config check Completed/ })).toBeVisible();
    const nextMessages: UIMessage[] = [...messages, { id: "prompt-b", role: "user", content: "Inspect the next setting", turnId: "turn-b", createdAt: 103_000 }];
    turnView.rerender(layout({ inputKey: "prompt-b", threadMessages: nextMessages }));
    expect(screen.getByTestId("subagent-task-tree")).toBe(turnList);
    expect(taskIds(turnList)).toEqual(["task-1", "cross-turn"]);
    expect(within(turnList).getByRole("button", { name: /Cross-turn check Stopping/ })).toBe(crossTurn);
    expect(screen.getByTestId("subagent-task-dock-trigger")).toHaveTextContent("Running: 1");
    emitTask(task({ task_id: "next", label: "Next check", created_at: 104, origin_turn_id: "turn-b", origin_message_id: "prompt-b" }));
    expect(taskIds(turnList)).toEqual(["task-1", "cross-turn", "next"]);
    await user.keyboard("{Escape}");
    expect(screen.getByTestId("subagent-task-dock-trigger")).not.toHaveTextContent("Completed:");
    const reopened = await openTaskList(user);
    expect(taskIds(reopened)).toEqual(["cross-turn", "next"]);
    await user.keyboard("{Escape}");
    const turnArchive = await openArchive(user);
    expect(taskIds(turnArchive)).toEqual(["old", "task-1"]);
    expect(within(turnArchive).getByRole("button", { name: /Config check Completed/ })).toBeVisible();
    expect(within(turnArchive).queryByRole("button", { name: /Cross-turn check|Next check/ })).not.toBeInTheDocument();
    expect(requestMutation).not.toHaveBeenCalled();

    await resetSubagentState();
    const clearView = render(layout({ inputKey: "prompt-a" }));
    await screen.findByTestId("subagent-task-dock-trigger");
    emitTask(task({ revision: 2, state: "done", completed_at: 102, result: "Earlier finding" }));
    expect(screen.getByTestId("subagent-task-dock-trigger")).toHaveTextContent("Completed: 1");
    clearView.rerender(layout({ inputKey: "prompt-b" }));
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    const clearArchive = await openArchive(user);
    expect(within(clearArchive).getByRole("button", { name: /Config check Completed/ })).toBeVisible();
    emitTask(task({ task_id: "next", label: "Next check", created_at: 103 }));
    expect(screen.getByTestId("subagent-task-dock-trigger")).toHaveTextContent("Running: 1");
    expect(taskIds(await openTaskList(user))).toEqual(["next"]);
    expect(requestMutation).not.toHaveBeenCalled();
  });

  it("treats initial terminal snapshots as history, keeps completed tasks readable until closed, and supports Markdown and image portals", async () => {
    vi.mocked(fetch).mockImplementation(async () => response([
      task({ state: "done", completed_at: 102, result: "Saved finding" }),
      task({ task_id: "failed", label: "Failed check", state: "error", created_at: 101, completed_at: 103, error: "Saved failure" }),
      task({ task_id: "cancelled", label: "Cancelled check", state: "cancelled", created_at: 102, completed_at: 104 }),
    ]));
    const user = userEvent.setup();
    const coldView = render(layout());
    const coldArchive = await screen.findByRole("region", { name: "Subtasks" });
    expect(within(coldArchive).getByRole("button", { name: /Subtasks/ })).toHaveAttribute("aria-expanded", "false");
    expect(within(coldArchive).queryByRole("button", { name: /Config check Completed/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    expect(screen.queryByTestId("subagent-task-tree")).not.toBeInTheDocument();
    await openArchive(user);
    expect(taskIds(coldArchive)).toEqual(["task-1", "failed", "cancelled"]);
    await user.click(within(coldArchive).getByRole("button", { name: /Config check Completed/ }));
    expect(within(screen.getByRole("dialog", { name: "Config check" })).getByText("Saved finding")).toBeVisible();
    coldView.unmount();
    render(layout());
    const restored = await screen.findByRole("region", { name: "Subtasks" });
    expect(within(restored).getByRole("button", { name: /Subtasks/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    vi.useFakeTimers();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    expect(restored).toBeVisible();
    expect(requestMutation).not.toHaveBeenCalled();

    await resetSubagentState();
    render(layout());
    const trigger = await screen.findByTestId("subagent-task-dock-trigger");
    expect(screen.getByTestId("composer")).toContainElement(trigger);
    expect(screen.getByTestId("messages")).not.toContainElement(trigger);
    expect(trigger).toHaveTextContent("Running: 1");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);
    const list = screen.getByTestId("subagent-task-tree");
    const row = within(list).getByRole("button", { name: /Config check Running/ });
    expect(row.querySelectorAll(".loading-ring-arc")).toHaveLength(1);
    await user.click(row);
    expect(screen.getByRole("dialog", { name: "Config check" })).toBeVisible();
    emitTask(task({ revision: 2, state: "done", completed_at: 102, result: "Verified the configuration" }));
    expect(screen.getByRole("dialog", { name: "Config check" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(within(list).getByRole("button", { name: /Config check Completed/ })).toBe(row);
    expect(row.querySelectorAll("svg")).toHaveLength(0);
    expect(row.firstElementChild?.firstElementChild).toHaveAttribute("aria-hidden", "true");
    await waitFor(() => expect(row).toHaveFocus());
    expect(await within(list).findByText("Verified the configuration")).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("subagent-task-tree")).not.toBeInTheDocument();
    expect(screen.queryByTestId("subagent-task-dock-trigger")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus());
    const archive = await openArchive(user);
    const archivedRow = within(archive).getByRole("button", { name: /Config check Completed/ });
    await user.click(archivedRow);
    expect(within(screen.getByRole("dialog", { name: "Config check" })).getByText("Verified the configuration")).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(archivedRow).toHaveFocus());
    expect(requestMutation).not.toHaveBeenCalled();

    await resetSubagentState();
    const mdResult = "## Findings\n\n**Verified** the configuration.\n\n" + "Verified the configuration. ".repeat(30)
      + "\n\n[Full evidence](https://example.com/evidence)\n\n[Unsafe link](javascript:alert(1))\n\n```ts\nconst verified = true;\n```\n\nFinal finding after the long result.";
    render(layout());
    const mdTree = await openTaskList(user);
    emitTask(task({ revision: 2, state: "done", completed_at: 102, result: mdResult }));
    expect(await within(mdTree).findByRole("heading", { name: "Findings", level: 2 })).toBeVisible();
    expect(within(mdTree).getByText("Verified", { selector: "strong" })).toBeVisible();
    expect(within(mdTree).getByText("Final finding after the long result.")).toBeVisible();
    const evidence = within(mdTree).getByRole("link", { name: "Full evidence" });
    expect(evidence).toHaveAttribute("href", "https://example.com/evidence");
    expect(evidence).toHaveAttribute("rel", "noreferrer noopener");
    expect(within(mdTree).queryByRole("link", { name: "Unsafe link" })).not.toBeInTheDocument();
    expect(mdTree.querySelector("pre")?.textContent).toContain("const verified = true;");
    await user.click(within(mdTree).getByText("Final finding after the long result."));
    expect(await within(screen.getByRole("dialog", { name: "Config check" })).findByRole("link", { name: /Full evidence/ })).toHaveAttribute("href", "https://example.com/evidence");

    await resetSubagentState();
    await preloadMarkdownText();
    render(layout());
    const imgTree = await openTaskList(user);
    emitTask(task({ revision: 2, state: "done", completed_at: 102, result: "![Result image](https://example.com/result.png)" }));
    await user.click(await within(imgTree).findByRole("button", { name: "View image: Result image" }));
    const viewer = screen.getByRole("dialog", { name: "Result image" });
    await user.click(within(viewer).getByRole("img", { name: "Result image" }));
    expect(screen.getAllByRole("dialog")).toEqual([viewer]);
    expect(screen.getByTestId("subagent-task-dock-trigger")).toHaveAttribute("aria-expanded", "true");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("subagent-task-tree")).toBe(imgTree);
    fireEvent.pointerDown(screen.getByTestId("messages"));
    expect(screen.queryByTestId("subagent-task-dock-trigger")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  it("opens owning tasks from tool/error rows, handles dock cancellation and ordering, and closes drawer on scope changes", async () => {
    vi.mocked(fetch).mockImplementation(async () => response([
      task({ tool_events: [{ name: "read_file", status: "running" }] }),
      task({ task_id: "sibling", label: "Sibling check", created_at: 101, tool_events: [{ name: "exec", status: "running" }] }),
    ]));
    const user = userEvent.setup();
    render(layout());
    const tree = await openTaskList(user);
    await user.click(within(tree).getByText("exec"));
    expect(screen.getByRole("dialog", { name: "Sibling check" })).toBeVisible();
    await user.keyboard("{Escape}");
    await user.click(within(tree).getByText("read_file"));
    expect(screen.getByRole("dialog", { name: "Config check" })).toBeVisible();
    await user.keyboard("{Escape}");
    emitTask(task({ revision: 2, state: "error", error: "Cannot read configuration", completed_at: 102 }));
    await user.click(within(tree).getByText("Cannot read configuration"));
    expect(screen.getByRole("dialog", { name: "Config check" })).toBeVisible();
    expect(requestMutation).not.toHaveBeenCalled();

    await resetSubagentState();
    vi.mocked(fetch).mockImplementation(async () => response([
      task({ task_id: "queued", label: "Waiting check", state: "queued", created_at: 101 }),
      task({ tool_events: [{ name: "read_file", status: "running" }, { name: "exec", status: "running" }, { name: "web_fetch", status: "error" }] }),
    ]));
    requestMutation.mockResolvedValue(task({ revision: 2, state: "cancelled", completed_at: 102 }));
    render(layout());
    const trigger = await screen.findByTestId("subagent-task-dock-trigger");
    expect(trigger).toHaveTextContent("Running: 2");
    await user.click(trigger);
    const list = screen.getByTestId("subagent-task-tree");
    expect(within(list).getByText("read_file")).toBeVisible();
    expect(within(list).getByText("exec")).toBeVisible();
    const runningTask = within(list).getByRole("button", { name: /Config check Running/ }).closest("li")!;
    expect(runningTask.querySelectorAll(".loading-ring-arc")).toHaveLength(1);
    expect(runningTask.querySelector('[data-product-icon="task-error"]')).toHaveClass("text-destructive");
    expect(taskIds(list)).toEqual(["task-1", "queued"]);
    await user.click(within(list).getByRole("button", { name: "Stop Config check" }));
    await within(list).findByRole("button", { name: /Config check Cancelled/ });
    emitTask(task({ task_id: "queued", label: "Waiting check", created_at: 101, revision: 2, state: "error", error: "Cannot read the file", completed_at: 103 }));
    expect(trigger).toHaveTextContent("Finished: 2");
    expect(trigger).toHaveTextContent("Review needed: 1");
    expect(within(list).getByText("Cannot read the file")).toBeVisible();
    expect(taskIds(list)).toEqual(["task-1", "queued"]);
    expect(requestMutation).toHaveBeenCalledTimes(1);
    expect(requestMutation).toHaveBeenCalledWith("subagent.cancel", { session_key: "websocket:a", task_id: "task-1" }, 20_000);
    expect(list).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus());
    const archive = await openArchive(user);
    expect(within(archive).getByRole("button", { name: /Config check Cancelled/ })).toBeVisible();
    expect(within(archive).getByRole("button", { name: /Waiting check Failed/ })).toBeVisible();

    for (const change of ["inactive", "hidden", "session"] as const) {
      await resetSubagentState();
      const view = render(layout());
      expect(await openTaskList(user), change).toBeVisible();
      view.rerender(layout({ active: change !== "inactive", visible: change !== "hidden", sessionKey: change === "session" ? "websocket:b" : "websocket:a" }));
      await waitFor(() => expect(screen.queryByTestId("subagent-task-tree"), change).not.toBeInTheDocument());
      if (change !== "session") expect(screen.queryByTestId("subagent-task-dock"), change).not.toBeInTheDocument();
      view.rerender(layout());
      expect(await screen.findByTestId("subagent-task-dock-trigger"), change).toHaveAttribute("aria-expanded", "false");
      expect(requestMutation, change).not.toHaveBeenCalled();
    }
  });

  it("renders child sessions with browser activity preferences, coalesced reads, session abort, and retryable errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/webui-thread")
      ? childThread("Configuration verified", false)
      : response([task({ state: "done", completed_at: 102 })])));
    const user = userEvent.setup();
    const prefView = render(layout({ historyEnabled: true }));
    const prefArchive = await screen.findByRole("region", { name: "Subtasks" });
    const summary = within(prefArchive).getByRole("button", { name: /Subtasks/ });
    expect(summary).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();

    act(() => { writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, activityMode: "expanded" }); });
    expect(summary).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("subagent-task-tree")).not.toBeInTheDocument();
    await openArchive(user);
    await user.click(within(prefArchive).getByRole("button", { name: /Config check Completed/ }));
    const prefDetail = screen.getByRole("dialog", { name: "Config check" });
    expect(await within(prefDetail).findByText("Configuration verified")).toBeVisible();
    expect(within(prefDetail).getByTestId("agent-activity-content")).toBeVisible();
    await user.click(within(prefDetail).getByRole("button", { name: /Collapse activity/ }));
    expect(within(prefDetail).queryByTestId("agent-activity-content")).not.toBeInTheDocument();

    act(() => { writeLocalPreferences(DEFAULT_LOCAL_PREFS); });
    expect(summary).toHaveAttribute("aria-expanded", "true");
    expect(within(prefDetail).queryByTestId("agent-activity-content")).not.toBeInTheDocument();
    act(() => { writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, activityMode: "expanded" }); });
    expect(within(prefDetail).getByTestId("agent-activity-content")).toBeVisible();
    prefView.unmount();

    render(layout({ historyEnabled: true }));
    const restoredPrefArchive = await screen.findByRole("region", { name: "Subtasks" });
    expect(within(restoredPrefArchive).getByRole("button", { name: /Subtasks/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    await openArchive(user);
    await user.click(within(restoredPrefArchive).getByRole("button", { name: /Config check Completed/ }));
    expect(await within(screen.getByRole("dialog")).findByTestId("agent-activity-content")).toBeVisible();

    await resetSubagentState();
    let completed = false;
    const childFetcher = vi.fn(async (url: string) => url.endsWith("/webui-thread")
      ? childThread(completed ? "## Findings\n\n- **Verified** the full session\n\n| Check | Result |\n| --- | --- |\n| Configuration | Passed |" : "Checking the configuration", !completed)
      : response([task()]));
    vi.stubGlobal("fetch", childFetcher);
    const childView = render(layout({ historyEnabled: true }));
    const childList = await openTaskList(user);
    await user.click(within(childList).getByRole("button", { name: /Config check Running/ }));
    const childDetail = screen.getByRole("dialog", { name: "Config check" });
    expect(await within(childDetail).findByText("Inspect configuration in the child session")).toBeVisible();
    expect(within(childDetail).getByText("Checking the configuration")).toBeVisible();
    expect(childFetcher).toHaveBeenCalledWith(
      "/api/sessions/websocket%3Aa/subagents/task-1/webui-thread", expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    completed = true;
    emitTask(task({ revision: 2, state: "done", completed_at: 102, result: "Bounded task summary" }));
    expect(await within(childDetail).findByRole("heading", { name: "Findings" })).toBeVisible();
    expect(within(childDetail).getByRole("table")).toHaveTextContent("ConfigurationPassed");
    expect(within(childDetail).queryByRole("button", { name: "New chat from here" })).not.toBeInTheDocument();
    expect(within(childDetail).getByText("Inspect configuration in the child session")).toBeVisible();
    expect(requestMutation).not.toHaveBeenCalled();
    childView.unmount();
    childFetcher.mockImplementation(async (url) => url.endsWith("/webui-thread") ? childThread("## Findings\n\nVerified the full session", false)
      : response([task({ revision: 2, state: "done", completed_at: 102 })]));
    render(layout({ historyEnabled: true }));
    const restoredChildArchive = await openArchive(user);
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    await user.click(within(restoredChildArchive).getByRole("button", { name: /Config check Completed/ }));
    expect(await within(screen.getByRole("dialog")).findByRole("heading", { name: "Findings" })).toBeVisible();

    await resetSubagentState();
    let resolveFirst!: (value: Response) => void;
    let resolveOld!: (value: Response) => void;
    let coalesceReads = 0;
    const readSignals: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/webui-thread")) return response([task()]);
      if (init?.signal) readSignals.push(init.signal);
      coalesceReads += 1;
      if (coalesceReads === 1) return new Promise<Response>((resolve) => { resolveFirst = resolve; });
      if (coalesceReads === 3) return new Promise<Response>((resolve) => { resolveOld = resolve; });
      return childThread("Latest child response", false);
    }));
    const coalesceView = render(layout({ historyEnabled: true }));
    const coalesceList = await openTaskList(user);
    await user.click(within(coalesceList).getByRole("button", { name: /Config check Running/ }));
    await waitFor(() => expect(coalesceReads).toBe(1));
    emitTask(task({ revision: 2, iteration: 2 }));
    emitTask(task({ revision: 3, iteration: 3 }));
    expect(coalesceReads).toBe(1);
    await act(async () => { resolveFirst(childThread("Earlier checkpoint")); });
    expect(await within(screen.getByRole("dialog")).findByText("Latest child response")).toBeVisible();
    expect(coalesceReads).toBe(2);
    emitTask(task({ revision: 4, iteration: 4 }));
    await waitFor(() => expect(coalesceReads).toBe(3));
    const coalesceDetail = within(screen.getByRole("dialog"));
    expect(coalesceDetail.getByText("Latest child response")).toBeVisible();
    expect(coalesceDetail.queryByLabelText("Loading earlier messages…")).not.toBeInTheDocument();
    const oldSignal = readSignals.at(-1);
    coalesceView.rerender(layout({ historyEnabled: true, sessionKey: "websocket:b" }));
    expect(await screen.findByTestId("subagent-task-dock-trigger")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => { resolveOld(childThread("Old session response")); });
    const nextList = await openTaskList(user);
    await user.click(within(nextList).getByRole("button", { name: /Config check Running/ }));
    const nextDetail = screen.getByRole("dialog");
    expect(await within(nextDetail).findByText("Latest child response")).toBeVisible();
    expect(within(nextDetail).queryByText("Old session response")).not.toBeInTheDocument();

    await resetSubagentState();
    let rejectRead!: (reason: Error) => void;
    let resolveRead!: (value: Response) => void;
    let retryReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!url.endsWith("/webui-thread")) return response([task()]);
      retryReads += 1;
      return new Promise<Response>((resolve, reject) => { resolveRead = resolve; rejectRead = reject; });
    }));
    render(layout({ historyEnabled: true }));
    const retryList = await openTaskList(user);
    await user.click(within(retryList).getByRole("button", { name: /Config check Running/ }));
    const retryDetail = screen.getByRole("dialog");
    const loading = within(retryDetail).getByRole("status");
    expect(loading.querySelectorAll(".thread-history-blocks > span")).toHaveLength(9);
    expect(loading.closest(".thread-history-status")).toHaveAttribute("data-state", "loading");
    await act(async () => { rejectRead(new Error("offline")); });
    const retry = await within(retryDetail).findByRole("button", { name: "Loading failed. Retry" });
    expect(retry.closest(".thread-history-status")).toHaveAttribute("data-state", "error");
    expect(retry.querySelectorAll(".thread-history-blocks > span")).toHaveLength(9);
    act(() => { retry.focus(); });
    expect(screen.getByRole("tooltip")).toHaveTextContent("offline");
    await user.keyboard("{Enter}");
    expect(retryReads).toBe(2);
    expect(within(retryDetail).getByRole("status").closest(".thread-history-status")).toHaveAttribute("data-state", "loading");
    await act(async () => { resolveRead(childThread("Recovered child response")); });
    expect(await within(retryDetail).findByText("Recovered child response")).toBeVisible();
    expect(within(retryDetail).queryByRole("status")).not.toBeInTheDocument();
  });

  it("handles HTTP completions, partial interruptions, detail Markdown updates, and cancellation race conditions", async () => {
    const user = userEvent.setup();
    const httpView = render(layout());
    const httpList = await openTaskList(user);
    const runningRow = within(httpList).getByRole("button", { name: /Config check Running/ });
    const trigger = screen.getByTestId("subagent-task-dock-trigger");
    vi.mocked(fetch).mockImplementation(async () => response([task({ revision: 2, state: "done", result: "Verified", completed_at: 102 })]));
    fireEvent(window, new Event("focus"));
    const completedRow = await within(httpList).findByRole("button", { name: /Config check Completed/ });
    expect(completedRow).toBe(runningRow);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(within(httpList).getByText("Verified")).toBeVisible();
    expect(screen.getByTestId("messages")).not.toContainElement(completedRow);
    expect(screen.getByTestId("messages")).not.toHaveTextContent("Verified");
    httpView.unmount();

    render(layout());
    const restoredArchive = await openArchive(user);
    expect(screen.queryByTestId("subagent-task-dock-trigger")).not.toBeInTheDocument();
    expect(screen.queryByTestId("subagent-task-tree")).not.toBeInTheDocument();
    await user.click(within(restoredArchive).getByRole("button", { name: /Config check Completed/ }));
    expect(within(screen.getByRole("dialog", { name: "Config check" })).getByText("Verified")).toBeVisible();
    expect(requestMutation).not.toHaveBeenCalled();

    await resetSubagentState();
    vi.mocked(fetch).mockResolvedValue(response([task({
      state: "interrupted", partial: true, result: "Found a conflicting setting",
      stop_reason: "host_restarted", completed_at: 102,
    })]));
    render(layout());
    const intArchive = await openArchive(user);
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    const intRow = within(intArchive).getByRole("button", { name: /Config check Interrupted/ });
    await user.click(intRow);
    const intDetail = screen.getByRole("dialog", { name: "Config check" });
    expect(intDetail).toHaveFocus();
    expect(within(intDetail).getByText("Interrupted")).toBeVisible();
    expect(within(intDetail).getByText("Found a conflicting setting")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Stop Config check" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(intRow).toHaveFocus());

    await resetSubagentState();
    let resolveRefresh!: (value: Response) => void;
    let resolveStop!: (value: SubagentTaskSnapshot) => void;
    requestMutation.mockImplementation(() => new Promise((resolve) => { resolveStop = resolve; }));
    render(layout());
    const raceList = await openTaskList(user);
    const activityStop = within(raceList).getByRole("button", { name: "Stop Config check" });
    const raceRow = within(raceList).getByRole("button", { name: /Config check Running/ });
    await user.click(raceRow);
    const raceDetail = screen.getByRole("dialog", { name: "Config check" });
    const stop = within(raceDetail).getByRole("button", { name: "Stop Config check" });
    expect(within(raceDetail).getByRole("heading", { name: "Config check" }).parentElement).toContainElement(stop);
    expect(raceDetail).toHaveAccessibleDescription("Running");
    expect(within(raceDetail).getByText("Running").parentElement).toHaveClass("sr-only");
    expect(stop.querySelector('[data-action-icon="stop"][data-active] .loading-ring-arc')).toBeInTheDocument();
    await user.click(stop);
    expect(stop).toBeDisabled();
    expect(stop).toHaveAttribute("aria-busy", "true");
    expect(activityStop).toBeDisabled();
    expect(activityStop).toHaveAttribute("aria-busy", "true");
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await act(async () => { resolveStop(task({ revision: 3, state: "cancelled", completed_at: 102 })); });
    expect(screen.getByRole("dialog", { name: "Config check" })).toBe(raceDetail);
    expect(raceDetail).toHaveTextContent("Cancelled");
    await act(async () => { resolveRefresh(response([task()])); });
    expect(raceDetail).toHaveTextContent("Cancelled");
    expect(within(raceDetail).queryByRole("button", { name: "Stop Config check" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(within(raceList).getByRole("button", { name: /Config check Cancelled/ })).toBe(raceRow);
    expect(within(raceList).queryByRole("button", { name: "Stop Config check" })).not.toBeInTheDocument();
    await waitFor(() => expect(raceRow).toHaveFocus());
    expect(requestMutation).toHaveBeenCalledTimes(1);
    expect(requestMutation).toHaveBeenCalledWith("subagent.cancel", { session_key: "websocket:a", task_id: "task-1" }, 20_000);

    await resetSubagentState();
    render(layout());
    const mdList = await openTaskList(user);
    const mdRow = within(mdList).getByRole("button", { name: /Config check Running/ });
    await user.click(mdRow);
    const mdDetail = screen.getByRole("dialog", { name: "Config check" });
    vi.mocked(fetch).mockImplementation(async () => response([task({ revision: 2, state: "done", completed_at: 102,
      result: "## Findings\n\n- **Release** resources\n- Cover exceptions\n\n```python\nawait connection.close()\n```\n\n| Check | Result |\n| --- | --- |\n| Cancellation | Passed |\n\n[Evidence](https://example.com/review)",
    })]));
    fireEvent(window, new Event("focus"));
    expect(await within(mdDetail).findByRole("heading", { name: "Findings" })).toBeVisible();
    expect(within(mdDetail).getByRole("list")).toHaveTextContent("Release resources");
    expect(within(mdDetail).getByRole("table")).toHaveTextContent("CancellationPassed");
    await waitFor(() => expect(mdDetail.querySelector("code")).toHaveTextContent("await connection.close()"));
    expect(mdDetail.querySelector("code")).toBeVisible();
    expect(within(mdDetail).getByRole("link", { name: /Evidence/ })).toHaveAttribute("href", "https://example.com/review");
    expect(mdDetail).toBeVisible();
    await user.keyboard("{Escape}");
    expect(mdList).toBeVisible();
    await waitFor(() => expect(mdRow).toHaveFocus());
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus());
    expect(await screen.findByRole("region", { name: "Subtasks" })).toBeVisible();
    expect(requestMutation).not.toHaveBeenCalled();
  });

  it("handles disabled/hidden panes, stop retries, background snapshot failures, malformed reads, and session switch discards", async () => {
    const user = userEvent.setup();
    const visView = render(layout({ enabled: false }));
    expect(fetch).not.toHaveBeenCalled();
    visView.rerender(layout({ visible: false }));
    expect(fetch).not.toHaveBeenCalled();
    visView.rerender(layout());
    const visList = await openTaskList(user);
    await user.click(within(visList).getByRole("button", { name: /Config check Running/ }));
    expect(screen.getByRole("dialog", { name: "Config check" })).toBeVisible();
    visView.rerender(layout({ visible: false }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent(window, new Event("focus"));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(chatHandlers.get("a")?.size).toBe(0);
    expect(statusHandlers.size).toBe(0);

    await resetSubagentState();
    requestMutation.mockRejectedValueOnce(new Error("Cannot stop task"));
    render(layout());
    const stopList = await openTaskList(user);
    await user.click(within(stopList).getByRole("button", { name: /Config check Running/ }));
    const stopDetail = screen.getByRole("dialog", { name: "Config check" });
    const stopBtn = within(stopDetail).getByRole("button", { name: "Stop Config check" });
    expect(within(stopDetail).getByRole("heading", { name: "Config check" }).parentElement).toContainElement(stopBtn);
    await user.click(stopBtn);
    expect(await within(stopDetail).findByRole("alert")).toHaveTextContent("Cannot stop task");
    expect(stopBtn).toBeEnabled();
    requestMutation.mockResolvedValueOnce(task({ revision: 2, state: "cancelled", completed_at: 102 }));
    await user.click(stopBtn);
    expect(screen.getByRole("dialog", { name: "Config check" })).toBe(stopDetail);
    expect(stopDetail).toHaveTextContent("Cancelled");
    expect(requestMutation).toHaveBeenCalledTimes(2);

    await resetSubagentState();
    requestMutation.mockRejectedValue(new Error("Cannot stop task"));
    render(layout());
    const bgList = await openTaskList(user);
    await user.click(within(bgList).getByRole("button", { name: "Stop Config check" }));
    await within(bgList).findByText("Cannot stop task");
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(within(bgList).getByText("Cannot stop task")).toBeVisible();
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    await act(async () => { fireEvent(window, new Event("focus")); });
    expect(within(bgList).getByRole("button", { name: /Config check Running/ })).toBeVisible();
    expect(within(bgList).getByText("Cannot stop task")).toBeVisible();

    await resetSubagentState();
    render(layout());
    const malList = await openTaskList(user);
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({
      tasks: [{ ...task(), label: { unexpected: true } }],
    }), { headers: { "content-type": "application/json" } }));
    await act(async () => { fireEvent(window, new Event("focus")); });
    expect(screen.getByRole("button", { name: /Config check Running/ })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    vi.mocked(fetch).mockImplementation(async () => response([task(), task()]));
    await act(async () => { fireEvent(window, new Event("focus")); });
    expect(screen.getByRole("button", { name: /Config check Running/ })).toBeVisible();
    vi.mocked(fetch).mockResolvedValue(response([task({ revision: 2, state: "done", completed_at: 102 })]));
    await act(async () => { fireEvent(window, new Event("focus")); });
    expect(within(malList).getByRole("button", { name: /Config check Completed/ })).toBeVisible();
    expect(screen.getByTestId("subagent-task-dock-trigger")).toHaveTextContent("Completed: 1");

    await resetSubagentState();
    let resolveOld!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    const switchView = render(layout());
    await waitFor(() => expect(resolveOld).toBeTypeOf("function"));
    vi.mocked(fetch).mockResolvedValue(response([task({ task_id: "task-b", label: "Other work" })]));
    switchView.rerender(layout({ sessionKey: "websocket:b" }));
    const nextList = await openTaskList(user);
    expect(within(nextList).getByRole("button", { name: /Other work Running/ })).toBeVisible();
    await act(async () => { resolveOld(response([task()])); });
    expect(screen.queryByText("Config check")).not.toBeInTheDocument();
  });

  it("anchors archived results to turns or initiating follow-ups and filters unmatched legacy work", async () => {
    const replay = [...messages, { id: "followup", role: "user", content: "Focus on errors", turnId: "turn-a", createdAt: 102_000 } satisfies UIMessage];
    const keys = unitKeysForDisplay(buildDisplayUnits(replay));
    expect(new Set(keys).size).toBe(keys.length);
    vi.mocked(fetch).mockImplementation(async () => response([
      task({ task_id: "second", label: "Second check", created_at: 101, origin_message_id: "old-prompt-id" }),
      task({ origin_message_id: "old-prompt-id", state: "done", completed_at: 102 }),
    ]));
    const user = userEvent.setup();
    render(layout({ threadMessages: replay }));
    const archive = await openArchive(user);
    expect(screen.getAllByRole("region", { name: "Subtasks" })).toHaveLength(1);
    expect(taskIds(archive)).toEqual(["task-1"]);
    expect(within(archive).getByRole("button", { name: /Config check Completed/ })).toBeVisible();
    expect(within(archive).queryByRole("button", { name: /Second check Running/ })).not.toBeInTheDocument();
    vi.mocked(fetch).mockImplementation(async () => response([
      task({ task_id: "second", revision: 2, label: "Second check", created_at: 101, origin_message_id: "old-prompt-id", state: "error", error: "Unreadable file", completed_at: 103 }),
      task({ origin_message_id: "old-prompt-id", state: "done", completed_at: 102 }),
    ]));
    fireEvent(window, new Event("focus"));
    await within(archive).findByRole("button", { name: /Second check Failed/ });
    expect(taskIds(archive)).toEqual(["task-1", "second"]);
    expect(screen.getAllByRole("region", { name: "Subtasks" })).toHaveLength(1);
    expect(within(archive).getByRole("button", { name: /Review needed: 1/ })).toBeVisible();
    expect(screen.getByText("Main answer").compareDocumentPosition(archive) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(archive.compareDocumentPosition(screen.getByText("Focus on errors")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await resetSubagentState();
    vi.mocked(fetch).mockImplementation(async () => response([task({ origin_message_id: "followup", state: "done", completed_at: 102 })]));
    render(layout({ threadMessages: [...messages, { id: "followup", role: "user", content: "Check more", turnId: "turn-a", createdAt: 102_000 }] }));
    const followupArchive = await openArchive(user);
    expect(within(followupArchive).getByRole("button", { name: /Config check Completed/ })).toBeVisible();
    expect(screen.getAllByRole("region", { name: "Subtasks" })).toHaveLength(1);
    expect(screen.getByText("Check more").compareDocumentPosition(followupArchive) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();

    await resetSubagentState();
    vi.mocked(fetch).mockImplementation(async () => response([
      task({ task_id: "legacy", revision: 0, label: "Nanjing weather", state: "done", completed_at: 102,
        origin_turn_id: "websocket:a:1791046873588004336", result: "## Nanjing\n\n- **Rain**" }),
      task({ created_at: 200 }),
    ]));
    const legacyView = render(layout());
    await screen.findByTestId("subagent-task-dock-trigger");
    expect(taskIds(await openTaskList(user))).toEqual(["task-1"]);
    expect(taskIds(screen.getByTestId("messages"))).toEqual([]);
    legacyView.rerender(layout({ threadMessages: [
      { id: "cached-prompt", role: "user", content: "Earlier cached prompt", createdAt: 99_000 },
      ...messages,
    ] }));
    expect(taskIds(screen.getByTestId("messages"))).toEqual([]);
    legacyView.unmount();
    render(layout());
    expect(taskIds(await openTaskList(user))).toEqual(["task-1"]);
    expect(taskIds(screen.getByTestId("messages"))).toEqual([]);
    expect(requestMutation).not.toHaveBeenCalled();

    await resetSubagentState();
    vi.mocked(fetch).mockImplementation(async () => response([
      task({ state: "done", completed_at: 102, result: "Verified in trajectory" }),
    ]));
    render(layout({
      threadMessages: [
        messages[0],
        {
          id: "subagent-trace",
          role: "tool",
          kind: "trace",
          content: 'subagent({"action":"create","label":"Config check"})',
          traces: ['subagent({"action":"create","label":"Config check"})'],
          turnId: "turn-a",
          createdAt: 100_500,
          toolEvents: [{ call_id: "sub-1", name: "subagent", phase: "end", arguments: { action: "create", label: "Config check" } }],
        },
        messages[1],
      ],
    }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(within(screen.getByTestId("messages")).queryByRole("region", { name: "Subtasks" })).not.toBeInTheDocument();
    expect(within(screen.getByTestId("messages")).getByRole("button", { name: /^Worked/ })).toHaveTextContent(/1 subtask/);
  });

  it("merges pre-read live events, tracks independent elapsed clocks, recovers on reconnect, and reads without live events", async () => {
    let resolveRead!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
    const user = userEvent.setup();
    render(layout());
    emitTask(task({ revision: 3, state: "done", result: "Verified", completed_at: 102 }));
    emitTask(task({ task_id: "task-2", label: "Sibling check", created_at: 101 }));
    const preList = await openTaskList(user);
    expect(within(preList).getByRole("button", { name: /Sibling check Running/ })).toBeVisible();
    await act(async () => { resolveRead(response([task()])); });
    expect(taskIds(preList)).toEqual(["task-2"]);
    expect(screen.getByTestId("subagent-task-dock-trigger")).toHaveTextContent("Running: 1");
    expect(screen.getByTestId("subagent-task-dock-trigger")).not.toHaveTextContent("Completed:");
    const preArchive = await openArchive(user);
    expect(within(preArchive).getByRole("button", { name: /Config check Completed/ })).toBeVisible();
    expect(screen.getAllByRole("region", { name: "Subtasks" })).toHaveLength(1);
    vi.useFakeTimers();
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(requestMutation).not.toHaveBeenCalled();

    await resetSubagentState();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(162_000));
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    render(layout());
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    fireEvent.click(screen.getByTestId("subagent-task-dock-trigger"));
    const clockRow = within(screen.getByTestId("subagent-task-tree")).getByRole("button", { name: /Config check Running/ });
    expect(within(clockRow).getByText("12s", { exact: true })).toBeVisible();
    fireEvent.click(clockRow);
    const clockDetail = screen.getByRole("dialog", { name: "Config check" });
    expect(clockDetail).toHaveAccessibleDescription("Running");
    const activity = within(clockDetail).getByRole("status", { name: "Thinking 1m 12s" });
    expect(activity).toHaveTextContent(/^Thinking 1m 12s$/);
    const duplicateElapsed = (elapsed: string) => within(clockDetail).queryByText((text, element) =>
      new RegExp(`\\b${elapsed}\\b`).test(text) && !activity.contains(element));
    expect(duplicateElapsed("12s")).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(within(clockRow).getByText("13s", { exact: true })).toBeVisible();
    expect(activity).toHaveAccessibleName("Thinking 1m 13s");
    expect(activity).toHaveTextContent(/^Thinking 1m 13s$/);
    expect(duplicateElapsed("13s")).not.toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.mocked(performance.now).mockRestore();

    await resetSubagentState();
    let resolveOld!: (value: Response) => void;
    render(layout());
    const recList = await openTaskList(user);
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(resolveOld).toBeTypeOf("function"));
    emitTask(task({ revision: 3, state: "cancelled", completed_at: 102 }));
    vi.mocked(fetch).mockImplementationOnce(async () => response([
      task({ revision: 2 }), task({ task_id: "task-2", label: "Recovered check", created_at: 101 }),
    ]));
    act(() => { statusHandlers.forEach((handler) => { handler("closed"); handler("open"); }); });
    await act(async () => { resolveOld(response([task()])); });
    await within(recList).findByRole("button", { name: /Recovered check Running/ });
    expect(within(recList).getByRole("button", { name: /Config check Cancelled/ })).toBeVisible();
    expect(taskIds(recList)).toEqual(["task-1", "task-2"]);
    expect(fetch).toHaveBeenCalledTimes(3);
    emitTask({ ...task(), revision: -1 });
    expect(within(recList).getByRole("button", { name: /Config check Cancelled/ })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await resetSubagentState();
    vi.mocked(fetch).mockImplementation(async () => response([task({ revision: undefined })]));
    vi.useFakeTimers();
    const noLiveView = render(layout({ liveEvents: false }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId("subagent-task-dock-trigger")).toHaveTextContent("Running: 1");
    fireEvent.click(screen.getByTestId("subagent-task-dock-trigger"));
    const noLiveList = screen.getByTestId("subagent-task-tree");
    expect(within(noLiveList).getByRole("button", { name: /Config check Running/ })).toBeVisible();
    vi.mocked(fetch).mockImplementation(async () => response([task({ revision: undefined, state: "done", completed_at: 102 })]));
    await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /Config check Running/ })).toBeVisible();
    await act(async () => { fireEvent(window, new Event("focus")); });
    expect(screen.getByTestId("subagent-task-dock-trigger")).toHaveTextContent("Completed: 1");
    expect(within(noLiveList).getByRole("button", { name: /Config check Completed/ })).toBeVisible();
    expect(client.onChat).not.toHaveBeenCalled();
    noLiveView.rerender(layout({ liveEvents: false, visible: false }));
    const reads = vi.mocked(fetch).mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(fetch).toHaveBeenCalledTimes(reads);
  });

  it("opens a subtask in-place in the interactive chat view using its websocket session key", async () => {
    const user = userEvent.setup();
    const onOpenPromotedChat = vi.fn();
    const runningTask = task({ revision: 2, state: "running" });
    vi.mocked(fetch).mockImplementation(async () => response([runningTask]));
    requestMutation.mockResolvedValueOnce({
      chat_id: "task-1",
      session_key: "websocket:task-1",
      parent_session_key: "websocket:a",
      task: runningTask,
    });
    render(layout({ onOpenPromotedChat }));
    await openTaskList(user);
    await user.click(screen.getByRole("button", { name: /Config check Running/ }));
    const dialog = await screen.findByRole("dialog", { name: "Config check" });
    await user.click(within(dialog).getByRole("button", { name: "Open in chat" }));
    await waitFor(() => expect(requestMutation).toHaveBeenCalledWith("subagent.promote", {
      session_key: "websocket:a",
      task_id: "task-1",
    }, 20_000));
    await waitFor(() => expect(onOpenPromotedChat).toHaveBeenCalledWith("websocket:task-1"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Config check" })).not.toBeInTheDocument());
  });
});
