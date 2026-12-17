import type { WorkspaceScopePayload } from "../../../../packages/client-core/sessions";
import type { ThreadProjectionEvent } from "./events";

export interface WebuiThreadRecordRange {
  turn: number;
  start: number;
  end: number;
}

interface WebuiThreadPagePayload {
  history_generation?: string | null;
  record_range?: WebuiThreadRecordRange;
  /** The fragment includes the canonical replacement for this turn's stored answers. */
  recovered_answers?: boolean;
  before_cursor?: string | null;
  has_more_before?: boolean;
  after_cursor?: string | null;
  has_more_after?: boolean;
  user_message_offset?: number;
  loaded_event_count?: number;
  truncated_oversized_turn?: boolean;
}

export interface PromptSummary {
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
  /** Cheap server revision used for application-managed conditional revalidation. */
  revision?: string;
  /** Canonical transcript events projected by the same reducer as live events. */
  events: ThreadProjectionEvent[];
  projection: "events";
  fork_boundary_event_index?: number;
  /** Turn ids backed by an explicit persisted ``turn_end`` event. */
  completed_turn_ids?: string[];
  has_pending_tool_calls?: boolean;
  /** Exact active turn when supplied by a current gateway. */
  active_turn_id?: string | null;
  page?: WebuiThreadPagePayload;
  workspace_scope?: WorkspaceScopePayload;
}

export interface WebuiThreadTraceDetailPayload {
  message_id: string;
  events: ThreadProjectionEvent[];
}
