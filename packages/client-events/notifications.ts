type RecoveryStatus = "resuming" | "awaiting_user" | "recovered" | "failed"
export interface RecoveryState {
  status: RecoveryStatus; recovery_id: string; reason?: string; attempts?: number; can_continue?: boolean;
  failure_error_kind?: string; failure_provider?: string; failure_model?: string; failure_detail?: string;
  reply_preserved?: boolean;
}
type CompactionReason = "idle" | "context_pressure" | "manual" | "provider_native"
export interface ContextCompaction {
  reason?: CompactionReason; id: string; phase: "started" | "succeeded" | "failed" | "cancelled";
}
export interface RetryStatus {
  state: "waiting" | "recovered" | "cleared" | "exhausted"; attempt: number; max_attempts?: number;
  error_kind: string; retry_after_s?: number;
}
type TurnFailureNotice = {
  event: "turn_failure_notice"; chat_id: string; failure_kind: "model" | "internal" | "tool";
  failure_error_kind?: string;
};
export type NotificationEvent =
  | TurnFailureNotice
  | ({ event: "retry_status"; chat_id: string; turn_id?: string } & RetryStatus)
  | ({ event: "recovery_state"; chat_id: string; turn_id?: string } & RecoveryState)
  | {
    event: "context_compaction"; chat_id: string; turn_id?: string; compaction_id: string;
    phase: ContextCompaction["phase"]; reason?: CompactionReason;
  }
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
const optional = (v: unknown, type: "boolean" | "number" | "string") => v === undefined || typeof v === type
const oneOf = <T extends string>(v: unknown, list: readonly T[]): v is T => typeof v === "string" && list.includes(v as T)
const RECOVERY_STR_KEYS = ["reason", "failure_error_kind", "failure_provider", "failure_model", "failure_detail"] as const
export const isCompactionReason = (v: unknown): v is CompactionReason =>
  oneOf(v, ["idle", "context_pressure", "manual", "provider_native"])
export const isCompactionPhase = (v: unknown): v is ContextCompaction["phase"] =>
  oneOf(v, ["started", "succeeded", "failed", "cancelled"])
export function isRecoveryState(value: unknown): value is RecoveryState {
  return isRecord(value) && oneOf(value.status, ["resuming", "awaiting_user", "recovered", "failed"])
    && typeof value.recovery_id === "string" && optional(value.attempts, "number")
    && optional(value.can_continue, "boolean") && optional(value.reply_preserved, "boolean")
    && RECOVERY_STR_KEYS.every(k => optional(value[k], "string"))
}
export function decodeNotification(value: unknown): NotificationEvent | null | undefined {
  if (!isRecord(value) || !oneOf(value.event, ["turn_failure_notice", "recovery_state", "context_compaction", "retry_status"])) return undefined
  if (typeof value.chat_id !== "string" || !optional(value.turn_id, "string")) return null
  if (value.event === "turn_failure_notice") {
    return oneOf(value.failure_kind, ["model", "internal", "tool"]) && optional(value.failure_error_kind, "string")
      ? value as TurnFailureNotice : null
  }
  if (value.event === "retry_status") return isRetryStatus(value) ? value as unknown as NotificationEvent : null
  if (value.event === "recovery_state") return isRecoveryState(value) ? value as unknown as NotificationEvent : null
  return typeof value.compaction_id === "string" && value.compaction_id.length > 0 && isCompactionPhase(value.phase)
    && (value.reason === undefined || isCompactionReason(value.reason)) ? value as unknown as NotificationEvent : null
}
function isRetryStatus(v: Record<string, unknown>): boolean {
  return oneOf(v.state, ["waiting", "recovered", "cleared", "exhausted"]) && typeof v.attempt === "number" && Number.isInteger(v.attempt) && v.attempt >= 1
    && (v.max_attempts === undefined || (typeof v.max_attempts === "number" && Number.isInteger(v.max_attempts) && v.max_attempts >= v.attempt))
    && typeof v.error_kind === "string"
    && (v.retry_after_s === undefined || (typeof v.retry_after_s === "number" && Number.isFinite(v.retry_after_s) && v.retry_after_s >= 0))
}
export function acceptsCompactionPhase(
  current: ContextCompaction["phase"] | undefined, incoming: ContextCompaction["phase"],
): boolean {
  return current === undefined || (current === "started" && incoming !== "started")
}
