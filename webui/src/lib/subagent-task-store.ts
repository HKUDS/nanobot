import { ClientSubagentTasks } from "../../../packages/client-core/client-subagent-tasks";
import { cancelSubagentTask, fetchSubagentTasks } from "./api";
import type { NanobotClient } from "./nanobot-client";

export function createSubagentTaskStore(client: Pick<NanobotClient, "attach" | "onStatus" | "requestMutation">) {
  return new ClientSubagentTasks({
    now: () => performance.now(),
    read: (token, key, window) => fetchSubagentTasks(token, key, window),
    cancel: (key, taskId) => cancelSubagentTask(client, key, taskId),
    watch(key, live, refresh) {
      // Task frames enter through NanobotClient.dispatch, independently of transcript replay.
      if (live) client.attach(key.slice("websocket:".length));
      let subscribing = true;
      const unsubscribe = live ? client.onStatus(status => {
        if (!subscribing && status === "open") refresh();
      }) : undefined;
      subscribing = false;
      window.addEventListener("focus", refresh);
      return () => {
        unsubscribe?.();
        window.removeEventListener("focus", refresh);
      };
    },
  });
}
