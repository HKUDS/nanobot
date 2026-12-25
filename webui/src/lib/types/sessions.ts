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
  waiting_input?: boolean;
}

export interface ActiveDialogueIntent {
  viewed?: true;
  queued?: boolean;
  unread?: boolean;
  pinned?: boolean;
}

export interface SubagentTasksPayload {
  tasks: SubagentTaskSnapshot[];
}

export interface PromotedSubagentChat {
  chat_id: string;
  session_key: string;
  parent_session_key: string;
  task: SubagentTaskSnapshot;
}
