import type { ChatSummary, SubagentTaskSnapshot, UIMessage } from "./types";

export function resolveParentSession(
  session: Pick<ChatSummary, "parentSessionKey" | "parentHandle"> | null | undefined,
  liveParent: { handle?: { name: string } | null; title?: string | null } | null | undefined,
): { key: string; label: string; navigable: boolean } | null {
  const key = session?.parentSessionKey ?? null;
  if (!key) return null;
  const handle = liveParent?.handle?.name ?? session?.parentHandle ?? null;
  const label = handle ? `@${handle}` : (liveParent?.title || null);
  return label ? { key, label, navigable: Boolean(liveParent) } : null;
}

export interface ObservedSubagentTask extends SubagentTaskSnapshot {
  observedAtMs: number;
}

export function isActiveSubagentTask(task: SubagentTaskSnapshot): boolean {
  return task.state === "queued" || task.state === "running" || task.state === "stopping";
}

export function latestSubagentInputKey(messages: readonly UIMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user" && !message.sessionMessage) {
      return message.turnId ? `user:${message.turnId}` : `replay:${message.id}`;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isSubagentTask(value: unknown): value is SubagentTaskSnapshot {
  if (!isRecord(value)) return false;
  const nullableText = (entry: unknown) => entry === null || typeof entry === "string";
  return typeof value.task_id === "string" && value.task_id.length > 0
    && typeof value.session_key === "string" && value.session_key.length > 0
    && typeof value.parent_session_key === "string" && value.parent_session_key.length > 0
    && (value.revision === undefined || (typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision >= 0))
    && typeof value.label === "string" && typeof value.task_description === "string"
    && typeof value.state === "string"
    && ["queued", "running", "stopping", "done", "incomplete", "error", "cancelled", "interrupted"].includes(value.state)
    && typeof value.promoted === "boolean"
    && typeof value.elapsed_seconds === "number" && Number.isFinite(value.elapsed_seconds) && value.elapsed_seconds >= 0
    && typeof value.created_at === "number" && Number.isFinite(value.created_at)
    && (value.completed_at === null || (typeof value.completed_at === "number" && Number.isFinite(value.completed_at)))
    && nullableText(value.origin_turn_id) && nullableText(value.origin_message_id)
    && nullableText(value.result) && nullableText(value.error) && nullableText(value.stop_reason)
    && typeof value.partial === "boolean"
    && Array.isArray(value.tool_events)
    && value.tool_events.every((entry: unknown) => isRecord(entry) && typeof entry.name === "string" && typeof entry.status === "string");
}

export function mergeSubagentTasks(
  current: ObservedSubagentTask[], incoming: SubagentTaskSnapshot[],
): ObservedSubagentTask[] {
  const tasks = new Map(current.map((task) => [task.task_id, task]));
  let changed = false;
  for (const task of incoming) {
    const previous = tasks.get(task.task_id);
    if (previous) {
      const revision = task.revision ?? 0;
      const previousRevision = previous.revision ?? 0;
      if (revision < previousRevision) continue;
      if (revision > 0 && revision === previousRevision && previous.promoted === task.promoted && previous.state === task.state) {
        continue;
      }
      if (revision === 0 && previousRevision === 0) {
        if (!["queued", "running", "stopping"].includes(previous.state)) continue;
        if (previous.state === "stopping" && ["queued", "running"].includes(task.state)) continue;
        if (previous.state === "running" && task.state === "queued") continue;
      }
    }
    tasks.set(task.task_id, { ...task, observedAtMs: performance.now() });
    changed = true;
  }
  return changed ? [...tasks.values()].sort((a, b) => a.created_at - b.created_at || a.task_id.localeCompare(b.task_id)) : current;
}
