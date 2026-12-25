export type SubagentTaskState =
  | "queued"
  | "running"
  | "waiting_input"
  | "stopping"
  | "done"
  | "incomplete"
  | "error"
  | "cancelled"
  | "interrupted";

export type SubagentDeliveryMode = "inline_turn" | "announce";

export interface SubagentDecisionOption {
  label: string;
  tradeoff?: string;
  recommended?: boolean;
}

export interface SubagentPendingQuestion {
  id: string;
  context: string;
  question: string;
  options: string[];
  asked_at: number;
  situation?: string;
  background?: string;
  assessment?: string;
  option_details?: SubagentDecisionOption[];
}

export interface SubagentTaskSnapshot {
  task_id: string;
  session_key: string;
  parent_session_key: string;
  title: string;
  task_description: string;
  model_preset: string | null;
  state: SubagentTaskState;
  promoted: boolean;
  revision: number;
  origin_turn_id: string | null;
  origin_message_id: string | null;
  created_at: number;
  completed_at: number | null;
  elapsed_seconds: number;
  result: string | null;
  stop_reason: string | null;
  error: string | null;
  pending_question?: SubagentPendingQuestion | null;
  delivery_mode?: SubagentDeliveryMode | null;
}

export type ObservedSubagentTask = Readonly<SubagentTaskSnapshot & { observedAtMs: number }>;

export function isActiveSubagentTask(task: SubagentTaskSnapshot): boolean {
  return task.state === "queued" || task.state === "running" || task.state === "stopping";
}

export function isWaitingSubagentTask<T extends SubagentTaskSnapshot>(
  task: T,
): task is T & { state: "waiting_input"; pending_question: SubagentPendingQuestion } {
  return task.state === "waiting_input" && task.pending_question != null;
}

export function isLiveSubagentTask(task: SubagentTaskSnapshot): boolean {
  return isActiveSubagentTask(task) || task.state === "waiting_input";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isSubagentDecisionOption(value: unknown): value is SubagentDecisionOption {
  if (!isRecord(value)) return false;
  return typeof value.label === "string" && value.label.trim().length > 0
    && (value.tradeoff === undefined || typeof value.tradeoff === "string")
    && (value.recommended === undefined || typeof value.recommended === "boolean");
}

export function isSubagentPendingQuestion(value: unknown): value is SubagentPendingQuestion {
  if (!isRecord(value)) return false;
  const optionalText = (entry: unknown) => entry === undefined || typeof entry === "string";
  return typeof value.id === "string" && value.id.length > 0
    && typeof value.context === "string"
    && typeof value.question === "string" && value.question.length > 0
    && Array.isArray(value.options) && value.options.every((option) => typeof option === "string")
    && typeof value.asked_at === "number" && Number.isFinite(value.asked_at)
    && optionalText(value.situation)
    && optionalText(value.background)
    && optionalText(value.assessment)
    && (
      value.option_details === undefined
      || (Array.isArray(value.option_details) && value.option_details.every(isSubagentDecisionOption))
    );
}

const SUBAGENT_TASK_STATES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "waiting_input",
  "stopping",
  "done",
  "incomplete",
  "error",
  "cancelled",
  "interrupted",
]);

export function isSubagentTask(value: unknown): value is SubagentTaskSnapshot {
  if (!isRecord(value)) return false;
  const nullableText = (entry: unknown) => entry === null || typeof entry === "string";
  return typeof value.task_id === "string" && value.task_id.length > 0
    && typeof value.session_key === "string" && value.session_key.length > 0
    && typeof value.parent_session_key === "string" && value.parent_session_key.length > 0
    && typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision >= 0
    && typeof value.title === "string" && typeof value.task_description === "string"
    && nullableText(value.model_preset)
    && typeof value.state === "string"
    && SUBAGENT_TASK_STATES.has(value.state)
    && typeof value.promoted === "boolean"
    && typeof value.elapsed_seconds === "number" && Number.isFinite(value.elapsed_seconds) && value.elapsed_seconds >= 0
    && typeof value.created_at === "number" && Number.isFinite(value.created_at)
    && (value.completed_at === null || (typeof value.completed_at === "number" && Number.isFinite(value.completed_at)))
    && nullableText(value.origin_turn_id) && nullableText(value.origin_message_id)
    && nullableText(value.result) && nullableText(value.error) && nullableText(value.stop_reason)
    && (
      value.pending_question === undefined
      || value.pending_question === null
      || isSubagentPendingQuestion(value.pending_question)
    )
    && (
      value.delivery_mode === undefined
      || value.delivery_mode === null
      || value.delivery_mode === "inline_turn"
      || value.delivery_mode === "announce"
    );
}

function supersedes(task: SubagentTaskSnapshot, previous: ObservedSubagentTask): boolean {
  if (previous.promoted && !task.promoted) return false;
  if (!isLiveSubagentTask(previous) && isLiveSubagentTask(task)) return false;
  if (task.revision > previous.revision) return true;
  if (task.revision < previous.revision) return false;
  return previous.promoted !== task.promoted
    || previous.state !== task.state
    || previous.title !== task.title
    || previous.pending_question?.id !== task.pending_question?.id;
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
