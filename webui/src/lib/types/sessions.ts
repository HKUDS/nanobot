import type { SubagentTaskSnapshot } from "../../../../packages/client-core/subagent-tasks";
import type { SessionAutomationJob } from "./automations";

export interface SessionDeleteItem {
  key: string;
  label: string;
}

export interface SessionDeleteResult {
  deleted: boolean;
  blocked_by_automations?: boolean;
  automations?: SessionAutomationJob[];
}

export interface ActiveDialogueRow {
  key: string;
  sequence: number;
  viewed_until_ms: number;
  active_until_ms: number;
  queued: boolean;
  unread: boolean;
  running: boolean;
  recovery: boolean;
  pinned: boolean;
}

export interface ActiveDialogueIntent extends Partial<Pick<ActiveDialogueRow, "queued" | "unread" | "pinned">> {
  viewed?: true;
}

export interface SubagentTasksPayload {
  tasks: SubagentTaskSnapshot[];
}

export interface PromotedSubagentChat extends Pick<SubagentTaskSnapshot, "session_key" | "parent_session_key"> {
  chat_id: string;
  task: SubagentTaskSnapshot;
}
