import type { GatewayOutbox } from "../../../../packages/client-core/gateway-outbox";
import type { GatewayReply, GatewayRequest } from "../../../../packages/client-core/gateway-requests";
import type { SessionModelOptions, WorkspaceScopePayload } from "../../../../packages/client-core/sessions";
import type { ThreadFact } from "../../../../packages/client-core/thread-coverage";
import type { AttachmentReference } from "../../../../packages/client-events/attachments";
import type { NotificationEvent, RecoveryState } from "../../../../packages/client-events/notifications";
import type {
  UIMessage, TurnUsage, UIMediaAttachment, UISessionMessage, TriggerCommandResultInfo, UIMediaKind,
  ContextInspection, ContextGraph, UIFileEdit, GoalStateWsPayload, WireFields,
} from "./messages";
import type { ActiveDialogueRow, ActiveDialogueIntent } from "./sessions";
import type { SidebarStatePayload } from "./workspaces";

export type SlashCommandLifecycle =
  | "side_channel"
  | "finalize_active_turn"
  | "stop_active_turn"
  | "agent_turn"
  | "agent_turn_with_args";

export interface SlashCommand {
  command: string;
  title: string;
  description: string;
  icon: string;
  argHint?: string;
  lifecycle: SlashCommandLifecycle;
  acceptsArgs: boolean;
}

type MessageFields<K extends keyof UIMessage> = WireFields<Pick<UIMessage, K>>;

type Turn = Pick<ThreadFact, "turn_id" | "turn_seq"> & MessageFields<"turnPhase"> & { chat_id: string };
type Mentions = MessageFields<"cliApps" | "mcpPresets" | "sessionMentions">;

interface InputOwner {
  waiting_for_model?: true;
  active_turn_id?: string;
  started_at?: number;
  media_urls?: UIMediaAttachment[];
}

type ReplySource = MessageFields<"source" | "responseSources" | "responseInputIds">;
type ReplyFields = MessageFields<"sideChannel" | "renderAs" | "toolEvents" | "traceDetail" | "latencyMs">;
type Usage = MessageFields<"usage" | "roundUsages" | "contextWindowTokens">;

type Stream = Pick<ThreadFact, "stream_id" | "text_from_seq">;
type StreamEnd = Stream & Pick<ThreadFact, "text">;
type Compaction = Extract<NotificationEvent, { event: "context_compaction" }>;

// These are the live turn events that can also appear in persisted history.
type ProjectedTurn = Turn & (
  | (InputOwner & Mentions & MessageFields<"inputId"> & {
      event: "user_message";
      text: string;
      starts_turn: boolean;
      created_at_ms?: number;
      provenance?: { session_message?: UISessionMessage };
    })
  | (ReplySource & ReplyFields & {
      event: "message";
      text: string;
      command_result?: { command: "/model"; switched_preset: string } | { command: "/trigger"; trigger: TriggerCommandResultInfo };
      reply_to?: string;
      media?: string[];
      media_urls?: Array<{ url: string; name?: string; kind?: UIMediaKind }>;
      kind?: "tool_hint" | "progress" | "reasoning";
    })
  | (Compaction & { context_snapshot?: ContextInspection; context_graph?: ContextGraph })
  | { event: "file_edit"; edits: UIFileEdit[] }
  | (Stream & ReplySource & { event: "delta"; text: string })
  | (StreamEnd & ReplySource & Pick<ThreadFact, "resuming" | "merge_next"> & { event: "stream_end" })
  | (Stream & { event: "reasoning_delta"; text: string })
  | (StreamEnd & { event: "reasoning_end" })
  | (Usage & Pick<ReplySource, "response_input_ids"> & {
      event: "model_request";
      request_usage?: TurnUsage | null;
      context_graph?: ContextGraph;
      request_id: string;
      run_id: string;
      sequence: number;
      phase: "started" | "completed" | "failed" | "cancelled";
    })
  | (Usage & Pick<ReplyFields, "latency_ms"> & {
      event: "turn_end";
      goal_state?: GoalStateWsPayload;
      outcome?: "completed" | "failed" | "cancelled" | "interrupted";
      failure_kind?: string;
      failure_error_kind?: string;
      failure_attempts?: number;
      failure_message?: string;
    })
);

export type ThreadProjectionEvent = ProjectedTurn & Pick<ThreadFact, "projection_receipts"> & {
  projection_id?: string;
  created_at_ms?: number;
};

interface ModelSelection {
  model_name: string;
  model_preset?: string | null;
}

export type InboundEvent =
  | GatewayReply
  | ProjectedTurn
  | (Turn & Exclude<NotificationEvent, Compaction>)
  | (Turn & Pick<ReplyFields, "tool_events"> & { event: "goal_status"; status: "running" | "idle"; started_at?: number })
  | (Turn & Required<Pick<ReplyFields, "tool_events">> & { event: "tool_activity" })
  | { event: "goal_state"; chat_id: string; goal_state: GoalStateWsPayload }
  | { event: "history_invalidated"; chat_id: string }
  | { event: "ready"; chat_id: string; client_id: string; upload?: unknown }
  | {
      event: "attached";
      chat_id: string;
      request_id?: string;
      temporary?: boolean;
      live_turn_ids?: string[];
      recovery_state?: RecoveryState;
      usage?: TurnUsage;
    }
  | (InputOwner & { event: "message_accepted"; chat_id: string; turn_id: string; starts_turn?: boolean })
  | { event: "pairing_changed" }
  | (ModelSelection & { event: "runtime_model_updated" })
  | (ModelSelection & {
      event: "turn_model_updated";
      chat_id: string;
      fallback?: boolean;
      reauth_provider?: string;
    })
  | {
      event: "session_updated";
      chat_id: string;
      scope?: "metadata" | "thread" | string;
      workspace_scope?: WorkspaceScopePayload;
    }
  | { event: "sessions_changed" }
  | { event: "active_dialogues"; rows: ActiveDialogueRow[] }
  | { event: "sidebar_state_updated"; state: SidebarStatePayload }
  | {
      event: "error";
      request_id?: string;
      chat_id?: string;
      detail?: string;
      reason?: string;
      turn_id?: string;
    };

export type Outbound =
  | GatewayRequest
  | { type: "attach"; chat_id: string; include_streams?: true }
  | { type: "set_sidebar_state"; state: SidebarStatePayload }
  | { type: "get_active_dialogues" }
  | ({ type: "update_active_dialogue"; key: string } & ActiveDialogueIntent)
  | { type: "discard_temporary_chat"; chat_id: string }
  | { type: "set_workspace_scope"; chat_id: string; workspace_scope: WorkspaceScopePayload }
  | (Parameters<GatewayOutbox["send"]>[0] & Mentions & {
      locale?: string;
      media?: AttachmentReference[];
      quoted_context?: string;
      intent?: "create_automation";
      model_options?: SessionModelOptions;
      workspace_scope?: WorkspaceScopePayload;
      webui?: true;
    });
