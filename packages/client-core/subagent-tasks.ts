export type SubagentTaskState =
  | "queued"
  | "running"
  | "stopping"
  | "done"
  | "incomplete"
  | "error"
  | "cancelled"
  | "interrupted";

export interface SubagentTaskSnapshot {
  task_id: string;
  session_key: string;
  parent_session_key: string;
  title: string;
  task_description: string;
  model_preset: string | null;
  state: SubagentTaskState;
  promoted: boolean;
  revision?: number;
  origin_turn_id: string | null;
  origin_message_id: string | null;
  created_at: number;
  completed_at: number | null;
  elapsed_seconds: number;
  result: string | null;
  stop_reason: string | null;
  error: string | null;
}

export type ObservedSubagentTask = Readonly<SubagentTaskSnapshot & { observedAtMs: number }>;

export function isActiveSubagentTask(task: SubagentTaskSnapshot): boolean {
  return task.state === "queued" || task.state === "running" || task.state === "stopping";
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
    && typeof value.title === "string" && typeof value.task_description === "string"
    && (value.model_preset === undefined || nullableText(value.model_preset))
    && typeof value.state === "string"
    && ["queued", "running", "stopping", "done", "incomplete", "error", "cancelled", "interrupted"].includes(value.state)
    && typeof value.promoted === "boolean"
    && typeof value.elapsed_seconds === "number" && Number.isFinite(value.elapsed_seconds) && value.elapsed_seconds >= 0
    && typeof value.created_at === "number" && Number.isFinite(value.created_at)
    && (value.completed_at === null || (typeof value.completed_at === "number" && Number.isFinite(value.completed_at)))
    && nullableText(value.origin_turn_id) && nullableText(value.origin_message_id)
    && nullableText(value.result) && nullableText(value.error) && nullableText(value.stop_reason);
}

function supersedes(task: SubagentTaskSnapshot, previous: ObservedSubagentTask): boolean {
  if (previous.promoted && !task.promoted) return false;
  if (!isActiveSubagentTask(previous) && isActiveSubagentTask(task)) return false;
  const revision = task.revision ?? 0;
  const previousRevision = previous.revision ?? 0;
  if (revision || previousRevision) {
    if (revision > previousRevision) return true;
    if (revision < previousRevision) return false;
    // Native title renames and promotion can update metadata without incrementing subagent_task.revision.
    return previous.promoted !== task.promoted || previous.state !== task.state || previous.title !== task.title;
  }
  // Unversioned reads must also respect cancellation, promotion, and terminal outcomes.
  if (!previous.promoted && task.promoted) return true;
  if (!isActiveSubagentTask(previous)) return previous.title !== task.title;
  if (previous.state === "stopping" && (task.state === "queued" || task.state === "running")) return false;
  return previous.state !== "running" || task.state !== "queued";
}

export function mergeSubagentTasks(
  current: readonly ObservedSubagentTask[],
  incoming: readonly SubagentTaskSnapshot[],
  now: () => number,
): readonly ObservedSubagentTask[] {
  const tasks = new Map(current.map((task) => [task.task_id, task]));
  let changed = false;
  for (const task of incoming) {
    const previous = tasks.get(task.task_id);
    if (previous && !supersedes(task, previous)) continue;
    tasks.set(task.task_id, Object.freeze({ ...task, observedAtMs: now() }));
    changed = true;
  }
  return changed
    ? Object.freeze([...tasks.values()].sort((a, b) => a.created_at - b.created_at || a.task_id.localeCompare(b.task_id)))
    : current;
}
