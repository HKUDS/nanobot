import type {
  PromotedSubagentChat, SubagentTaskSnapshot, SubagentTasksPayload, WebuiThreadPersistedPayload,
} from "../types";
import { isSubagentTask } from "../subagent-tasks";
import { request, sessionPath, type WebUIMutationTransport, mutation } from "./transport";
import { isRecord, parseWebuiThreadPayload } from "./history";

export async function fetchSubagentTasks(
  token: string,
  sessionKey: string,
  signal?: AbortSignal,
): Promise<SubagentTasksPayload> {
  const payload = await request<unknown>(
    `${sessionPath(sessionKey)}/subagents`,
    token,
    { signal, cache: "no-store" },
  );
  if (
    !isRecord(payload)
    || !Array.isArray(payload.tasks)
    || !payload.tasks.every(isSubagentTask)
    || new Set(payload.tasks.map((task) => task.task_id)).size !== payload.tasks.length
  ) {
    throw new Error("Invalid subagent tasks response");
  }
  return { tasks: payload.tasks };
}

export async function fetchSubagentThread(
  token: string,
  sessionKey: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<WebuiThreadPersistedPayload> {
  const payload = await request<unknown>(
    `${sessionPath(sessionKey, taskId)}/webui-thread`,
    token,
    { signal, cache: "no-store" },
  );
  return parseWebuiThreadPayload(payload);
}

function taskAction(transport: WebUIMutationTransport, action: "promote" | "cancel", sessionKey: string, taskId: string) {
  return mutation<unknown>(transport, `subagent.${action}`, { session_key: sessionKey, task_id: taskId });
}

export async function promoteSubagentTask(
  transport: WebUIMutationTransport,
  sessionKey: string,
  taskId: string,
): Promise<PromotedSubagentChat> {
  const res = await taskAction(transport, "promote", sessionKey, taskId);
  if (
    !isRecord(res)
    || typeof res.chat_id !== "string"
    || !res.chat_id
    || typeof res.session_key !== "string"
    || !res.session_key
    || typeof res.parent_session_key !== "string"
    || !isSubagentTask(res.task)
    || res.task.task_id !== taskId
  ) {
    throw new Error("Invalid subagent promotion response");
  }
  return res as unknown as PromotedSubagentChat;
}

export async function cancelSubagentTask(
  transport: WebUIMutationTransport,
  sessionKey: string,
  taskId: string,
): Promise<SubagentTaskSnapshot> {
  const body = await taskAction(transport, "cancel", sessionKey, taskId);
  const task = isRecord(body) ? body.task : body;
  if (!isSubagentTask(task) || task.task_id !== taskId) {
    throw new Error("Invalid subagent cancellation response");
  }
  return task;
}
