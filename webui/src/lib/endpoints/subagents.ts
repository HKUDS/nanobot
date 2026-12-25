import type { AttachmentReference } from "../../../../packages/client-events/attachments";
import type {
  PromotedSubagentChat, SubagentTaskSnapshot, SubagentTasksPayload, WebuiThreadPersistedPayload,
} from "../types";
import { isSubagentTask } from "../subagent-tasks";
import { request, type WebUIMutationTransport, mutation } from "./transport";
import { isRecord, parseWebuiThreadPayload } from "./history";

export async function fetchSubagentTasks(
  token: string,
  sessionKey: string,
  signal?: AbortSignal,
): Promise<SubagentTasksPayload> {
  const payload = await request<unknown>(
    `/api/sessions/${encodeURIComponent(sessionKey)}/subagents`,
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
    `/api/sessions/${encodeURIComponent(sessionKey)}/subagents/${encodeURIComponent(taskId)}/webui-thread`,
    token,
    { signal, cache: "no-store" },
  );
  return parseWebuiThreadPayload(payload);
}

export async function promoteSubagentTask(
  transport: WebUIMutationTransport,
  sessionKey: string,
  taskId: string,
): Promise<PromotedSubagentChat> {
  const res = await mutation<Record<string, unknown>>(transport, "subagent.promote", {
    session_key: sessionKey,
    task_id: taskId,
  });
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

export type SubagentSpawnMediaItem = string | AttachmentReference;

export interface SpawnSubagentTaskInput {
  content: string;
  media?: readonly SubagentSpawnMediaItem[];
  model_preset?: string | null;
  origin_message_id?: string | null;
}

export async function spawnSubagentTask(
  transport: WebUIMutationTransport,
  sessionKey: string,
  input: SpawnSubagentTaskInput,
): Promise<SubagentTaskSnapshot> {
  const modelPreset = input.model_preset?.trim();
  const body = await mutation<Record<string, unknown>>(transport, "subagent.spawn", {
    session_key: sessionKey,
    content: input.content,
    ...(input.media?.length ? { media: input.media } : {}),
    ...(modelPreset ? { model_preset: modelPreset } : {}),
    ...(input.origin_message_id ? { origin_message_id: input.origin_message_id } : {}),
  });
  const task = isRecord(body) ? body.task : body;
  if (!isSubagentTask(task)) {
    throw new Error("Invalid subagent spawn response");
  }
  return task;
}

export async function backgroundActiveTurn(
  transport: WebUIMutationTransport,
  sessionKey: string,
  turnId?: string | null,
): Promise<SubagentTaskSnapshot> {
  const body = await mutation<Record<string, unknown>>(transport, "subagent.background_turn", {
    session_key: sessionKey,
    ...(turnId ? { turn_id: turnId } : {}),
  });
  const task = isRecord(body) ? body.task : body;
  if (!isSubagentTask(task)) {
    throw new Error("Invalid subagent background turn response");
  }
  return task;
}

export async function answerSubagentTask(
  transport: WebUIMutationTransport,
  sessionKey: string,
  taskId: string,
  questionId: string,
  reply: string,
): Promise<SubagentTaskSnapshot> {
  const body = await mutation<Record<string, unknown>>(transport, "subagent.answer", {
    session_key: sessionKey,
    task_id: taskId,
    question_id: questionId,
    reply,
  });
  const task = isRecord(body) ? body.task : body;
  if (!isSubagentTask(task) || task.task_id !== taskId) {
    throw new Error("Invalid subagent answer response");
  }
  return task;
}

export async function cancelSubagentTask(
  transport: WebUIMutationTransport,
  sessionKey: string,
  taskId: string,
): Promise<SubagentTaskSnapshot> {
  const body = await mutation<Record<string, unknown>>(transport, "subagent.cancel", {
    session_key: sessionKey,
    task_id: taskId,
  });
  const task = isRecord(body) ? body.task : body;
  if (!isSubagentTask(task) || task.task_id !== taskId) {
    throw new Error("Invalid subagent cancellation response");
  }
  return task;
}
