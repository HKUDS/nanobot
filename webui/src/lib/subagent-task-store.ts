import { ClientSubagentTasks } from "../../../packages/client-core/client-subagent-tasks";
import { answerSubagentTask, cancelSubagentTask, fetchSubagentTasks } from "./api";
import type { NanobotClient } from "./nanobot-client";

export function createSubagentTaskStore(
  client: Pick<NanobotClient, "onSessionUpdate" | "onStatus" | "requestMutation">,
) {
  return new ClientSubagentTasks({
    now: () => performance.now(),
    read: (token, key) => fetchSubagentTasks(token, key),
    cancel: (key, taskId) => cancelSubagentTask(client, key, taskId),
    answer: (key, taskId, questionId, reply) => answerSubagentTask(client, key, taskId, questionId, reply),
    watch(key, live, refresh) {
      const chatId = key.startsWith("websocket:") ? key.slice("websocket:".length) : null;
      let subscribing = true;
      const unsubscribeUpdate = live && chatId
        ? client.onSessionUpdate((updatedChatId, scope) => {
          if (updatedChatId === chatId && scope === "subagents") refresh();
        })
        : undefined;
      const unsubscribeStatus = live
        ? client.onStatus((status) => {
          if (!subscribing && status === "open") refresh();
        })
        : undefined;
      subscribing = false;
      window.addEventListener("focus", refresh);
      return () => {
        unsubscribeUpdate?.();
        unsubscribeStatus?.();
        window.removeEventListener("focus", refresh);
      };
    },
  });
}
