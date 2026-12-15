export type SubagentTaskState = "queued" | "running" | "stopping" | "done" | "incomplete" | "error" | "cancelled" | "interrupted";

export interface SubagentTaskSnapshot {
  task_id: string;
  revision?: number;
  origin_message_id: string | null;
  origin_turn_id: string | null;
  created_at: number;
  completed_at: number | null;
  label: string;
  task_description: string;
  state: SubagentTaskState;
  phase: string;
  elapsed_seconds: number;
  iteration: number;
  tool_events: readonly Readonly<{ name: string; status: string }>[];
  usage: Readonly<Record<string, number | string | null>> | null;
  receipts: Readonly<Record<string, "accepted" | "delivered" | "undelivered">>;
  result: string | null;
  partial: boolean;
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
    && (value.revision === undefined || (typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision >= 0))
    && typeof value.label === "string" && typeof value.task_description === "string"
    && typeof value.phase === "string" && typeof value.state === "string"
    && ["queued", "running", "stopping", "done", "incomplete", "error", "cancelled", "interrupted"].includes(value.state)
    && typeof value.elapsed_seconds === "number" && Number.isFinite(value.elapsed_seconds) && value.elapsed_seconds >= 0
    && typeof value.iteration === "number" && Number.isInteger(value.iteration) && value.iteration >= 0
    && typeof value.created_at === "number" && Number.isFinite(value.created_at)
    && (value.completed_at === null || (typeof value.completed_at === "number" && Number.isFinite(value.completed_at)))
    && nullableText(value.origin_turn_id) && nullableText(value.origin_message_id)
    && nullableText(value.result) && nullableText(value.error) && nullableText(value.stop_reason)
    && typeof value.partial === "boolean"
    && Array.isArray(value.tool_events) && value.tool_events.every((entry: unknown) => isRecord(entry) && typeof entry.name === "string" && typeof entry.status === "string")
    && isRecord(value.receipts) && Object.values(value.receipts).every((entry) => typeof entry === "string" && ["accepted", "delivered", "undelivered"].includes(entry))
    && (value.usage === null || (isRecord(value.usage) && Object.values(value.usage).every((entry) => entry === null || typeof entry === "string" || (typeof entry === "number" && Number.isFinite(entry)))));
}

function supersedes(task: SubagentTaskSnapshot, previous: ObservedSubagentTask): boolean {
  if (!isActiveSubagentTask(previous) && isActiveSubagentTask(task)) return false;
  if (task.revision || previous.revision) return (task.revision ?? 0) > (previous.revision ?? 0);
  // Unversioned reads must also respect cancellation and terminal outcomes.
  if (!isActiveSubagentTask(previous)) return false;
  if (previous.state === "stopping" && (task.state === "queued" || task.state === "running")) return false;
  return previous.state !== "running" || task.state !== "queued";
}

export function mergeSubagentTasks(
  current: readonly ObservedSubagentTask[], incoming: readonly SubagentTaskSnapshot[], now: () => number,
): readonly ObservedSubagentTask[] {
  const tasks = new Map(current.map((task) => [task.task_id, task]));
  let changed = false;
  for (const task of incoming) {
    const previous = tasks.get(task.task_id);
    if (previous && !supersedes(task, previous)) continue;
    tasks.set(task.task_id, Object.freeze({
      ...task, observedAtMs: now(),
      tool_events: Object.freeze(task.tool_events.map(event => Object.freeze({ ...event }))),
      usage: task.usage && Object.freeze({ ...task.usage }), receipts: Object.freeze({ ...task.receipts }),
    }));
    changed = true;
  }
  return changed ? Object.freeze([...tasks.values()].sort((a, b) => a.created_at - b.created_at || a.task_id.localeCompare(b.task_id))) : current;
}
