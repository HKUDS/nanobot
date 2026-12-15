import type { UIMessage } from "./types";

export { isActiveSubagentTask, isSubagentTask, type ObservedSubagentTask } from "../../../packages/client-core/subagent-tasks";

export function latestSubagentInputKey(messages: readonly UIMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user" && !message.sessionMessage) {
      return message.turnId ? `user:${message.turnId}` : `replay:${message.id}`;
    }
  }
  return null;
}
