import { act } from "@testing-library/react";
import { vi } from "vitest";
import { createSubagentTaskStore } from "@/lib/subagent-task-store";
import type { ConnectionStatus, SubagentTaskSnapshot } from "@/lib/types";

export function taskTestClient() {
  const statusHandlers = new Set<(status: ConnectionStatus) => void>();
  const sessionUpdateHandlers = new Set<(chatId: string, scope: string) => void>();
  const host = {
    requestMutation: vi.fn(),
    onSessionUpdate(handler: (chatId: string, scope: string) => void) {
      sessionUpdateHandlers.add(handler);
      return () => { sessionUpdateHandlers.delete(handler); };
    },
    onStatus(handler: (status: ConnectionStatus) => void) {
      statusHandlers.add(handler);
      handler("open");
      return () => { statusHandlers.delete(handler); };
    },
  };
  const client = { ...host, subagentTasks: createSubagentTaskStore(host) };
  return {
    client,
    requestMutation: host.requestMutation,
    statusHandlers,
    sessionUpdateHandlers,
    emitTask(snapshot: SubagentTaskSnapshot, chatId = "a") {
      act(() => client.subagentTasks.observe(`websocket:${chatId}`, snapshot));
    },
    reset() {
      host.requestMutation.mockReset();
      statusHandlers.clear();
      sessionUpdateHandlers.clear();
      client.subagentTasks = createSubagentTaskStore(host);
    },
  };
}
