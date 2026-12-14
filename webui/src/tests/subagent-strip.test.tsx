import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SubagentStrip } from "@/components/thread/SubagentStrip";
import { ToastProvider } from "@/components/ui/toast";
import * as api from "@/lib/api";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { SubagentTask } from "@/lib/types";

function makeClient() {
  const sessionListeners = new Set<(chatId: string, scope?: string) => void>();
  const statusListeners = new Set<(status: string) => void>();
  const client = {
    onSessionUpdate: vi.fn((cb: (chatId: string, scope?: string) => void) => {
      sessionListeners.add(cb);
      return () => sessionListeners.delete(cb);
    }),
    onStatus: vi.fn((cb: (status: string) => void) => {
      statusListeners.add(cb);
      return () => statusListeners.delete(cb);
    }),
    requestMutation: vi.fn(),
  } as unknown as NanobotClient;
  return {
    client,
    emitSessionUpdate: (chatId: string, scope?: string) => {
      sessionListeners.forEach((cb) => cb(chatId, scope));
    },
  };
}

function makeTask(overrides: Partial<SubagentTask> = {}): SubagentTask {
  return {
    task_id: "task-1",
    session_key: "websocket:task-1",
    parent_session_key: "websocket:parent-1",
    label: "Research docs",
    state: "running",
    promoted: false,
    origin_turn_id: null,
    origin_message_id: null,
    created_at: 1000,
    completed_at: null,
    stop_reason: null,
    error: null,
    ...overrides,
  };
}

describe("SubagentStrip", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders tasks, promotes on Open in chat, and stops active unpromoted tasks", async () => {
    const task = makeTask();
    const fetchSpy = vi.spyOn(api, "fetchSubagentTasks").mockResolvedValue([task]);
    const promoteSpy = vi.spyOn(api, "promoteSubagentTask").mockResolvedValue({
      chat_id: "task-1",
      session_key: "websocket:task-1",
      parent_session_key: "websocket:parent-1",
      task: { ...task, promoted: true },
    });
    const cancelSpy = vi.spyOn(api, "cancelSubagentTask").mockResolvedValue({
      ...task,
      state: "cancelled",
    });
    const onOpenSubagentChat = vi.fn();
    const { client, emitSessionUpdate } = makeClient();

    render(
      <ToastProvider scopeKey="websocket:parent-1">
        <SubagentStrip
          client={client}
          token="tok"
          sessionKey="websocket:parent-1"
          chatId="parent-1"
          onOpenSubagentChat={onOpenSubagentChat}
        />
      </ToastProvider>,
    );

    expect(await screen.findByText("Research docs")).toBeInTheDocument();
    expect(screen.getByTestId("subagent-stop-task-1")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("subagent-open-task-1"));
    await waitFor(() => {
      expect(promoteSpy).toHaveBeenCalledWith(client, "websocket:parent-1", "task-1");
      expect(onOpenSubagentChat).toHaveBeenCalledWith("websocket:task-1");
    });

    // Once promoted, Stop button is hidden and clicking Open navigates directly without re-promoting.
    expect(screen.queryByTestId("subagent-stop-task-1")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("subagent-open-task-1"));
    expect(promoteSpy).toHaveBeenCalledTimes(1);
    expect(onOpenSubagentChat).toHaveBeenCalledTimes(2);

    // Subagent update event triggers refresh and Stop works on an active background task.
    const task2 = makeTask({ task_id: "task-2", session_key: "websocket:task-2", label: "Second" });
    fetchSpy.mockResolvedValueOnce([task2]);
    emitSessionUpdate("parent-1", "subagents");
    expect(await screen.findByText("Second")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("subagent-stop-task-2"));
    await waitFor(() => {
      expect(cancelSpy).toHaveBeenCalledWith(client, "websocket:parent-1", "task-2");
    });
  });
});
