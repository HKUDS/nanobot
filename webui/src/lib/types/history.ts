import type { WorkspaceScopePayload } from "../../../../packages/client-core/sessions";
import type { SessionReadState } from "../../../../packages/client-events/read-state";
import type { ThreadProjectionEvent } from "./events";

interface WebuiThreadRecordRange {
  turn: number;
  start: number;
  end: number;
}

interface WebuiThreadPagePayload {
  history_generation?: string | null;
  record_range?: WebuiThreadRecordRange;
  recovered_answers?: boolean;
  before_cursor?: string | null;
  has_more_before?: boolean;
  after_cursor?: string | null;
  has_more_after?: boolean;
  user_message_offset?: number;
  truncated_oversized_turn?: boolean;
}

interface PromptSummary {
  id: string;
  inputId?: string;
  preview: string;
  answerPreview: string;
  createdAt: number;
  cursor: string;
  turnId: string;
}

export interface PromptIndex {
  prompts: PromptSummary[];
  revision?: string;
}

export interface WebuiThreadPersistedPayload {
  schemaVersion: number;
  sessionKey?: string;
  revision?: string;
  events: ThreadProjectionEvent[];
  projection: "events";
  fork_boundary_event_index?: number;
  read_state?: SessionReadState;
  read_cursor?: number;
  completed_turn_ids?: string[];
  has_pending_tool_calls?: boolean;
  active_turn_id?: string | null;
  page?: WebuiThreadPagePayload;
  workspace_scope?: WorkspaceScopePayload;
}

export interface WebuiThreadTraceDetailPayload {
  message_id: string;
  events: ThreadProjectionEvent[];
}
