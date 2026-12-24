import type { SessionReadState } from "../../../../packages/client-events/read-state";
import type { NotificationEvent, RecoveryState } from "../../../../packages/client-events/notifications";
import type { SessionModelOptions, WorkspaceScopePayload } from "../../../../packages/client-core/sessions";
import type {
  UITurnPhase, TurnUsage, UIMediaAttachment, UICliAppAttachment, UIMcpPresetAttachment,
  SessionMention, UISessionMessage, TriggerCommandResultInfo, UIMediaKind, ToolProgressEvent,
  UITraceDetail, UIMessageSource, ResponseSource, AgentUIBlob, ContextInspection, ContextGraph,
  UIFileEdit, RoundUsage, GoalStateWsPayload, OutboundCliAppMention, OutboundMcpPresetMention,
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

interface InboundTurnMetadata {
  turn_id?: string;
  turn_phase?: UITurnPhase;
  turn_seq?: number;
}

export type InboundEvent =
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
  | {
      event: "message_accepted";
      chat_id: string;
      turn_id: string;
      waiting_for_model?: true;
      media_urls?: UIMediaAttachment[];
      starts_turn?: boolean;
      active_turn_id?: string;
      started_at?: number;
    }
  | ({
      event: "user_message";
      chat_id: string;
      text: string;
      waiting_for_model?: true;
      turn_id?: string;
      active_turn_id?: string;
      starts_turn: boolean;
      started_at?: number;
      created_at_ms?: number;
      media_urls?: UIMediaAttachment[];
      cli_apps?: UICliAppAttachment[];
      mcp_presets?: UIMcpPresetAttachment[];
      session_mentions?: SessionMention[];
      provenance?: { session_message?: UISessionMessage };
      input_id?: string;
    } & InboundTurnMetadata)
  | ({
      event: "message";
      chat_id: string;
      text: string;
      side_channel?: true;
      command_result?: { command: "/model"; switched_preset: string } | { command: "/trigger"; trigger: TriggerCommandResultInfo };
      render_as?: "text";
      reply_to?: string;
      media?: string[];
      media_urls?: Array<{ url: string; name?: string; kind?: UIMediaKind }>;
      tool_events?: ToolProgressEvent[];
      trace_detail?: UITraceDetail;
      kind?: "tool_hint" | "progress" | "reasoning";
      latency_ms?: number;
      source?: UIMessageSource;
      response_sources?: ResponseSource[];
      response_input_ids?: string[];
      agent_ui?: AgentUIBlob;
    } & InboundTurnMetadata)
  | (Exclude<NotificationEvent, { event: "context_compaction" }> & InboundTurnMetadata)
  | (Extract<NotificationEvent, { event: "context_compaction" }> & InboundTurnMetadata & { context_snapshot?: ContextInspection; context_graph?: ContextGraph })
  | ({
      event: "file_edit";
      chat_id: string;
      edits: UIFileEdit[];
    } & InboundTurnMetadata)
  | ({
      event: "delta";
      chat_id: string;
      text: string;
      text_from_seq?: number;
      stream_id?: string;
      source?: UIMessageSource;
      response_sources?: ResponseSource[];
      response_input_ids?: string[];
    } & InboundTurnMetadata)
  | ({
      event: "stream_end";
      chat_id: string;
      stream_id?: string;
      text?: string;
      text_from_seq?: number;
      source?: UIMessageSource;
      response_sources?: ResponseSource[];
      response_input_ids?: string[];
      resuming?: boolean;
      merge_next?: boolean;
    } & InboundTurnMetadata)
  | ({
      event: "reasoning_delta";
      chat_id: string;
      text: string;
      text_from_seq?: number;
      stream_id?: string;
    } & InboundTurnMetadata)
  | ({
      event: "reasoning_end";
      chat_id: string;
      stream_id?: string;
      text?: string;
      text_from_seq?: number;
    } & InboundTurnMetadata)
  | { event: "pairing_changed" }
  | {
      event: "runtime_model_updated";
      model_name: string;
      model_preset?: string | null;
    }
  | {
      event: "turn_model_updated";
      chat_id: string;
      model_name: string;
      model_preset?: string | null;
      fallback?: boolean;
      reauth_provider?: string;
    }
  | ({
      event: "model_request";
      request_usage?: TurnUsage | null;
      context_graph?: ContextGraph;
      chat_id: string;
      request_id: string;
      run_id: string;
      sequence: number;
      phase: "started" | "completed" | "failed" | "cancelled";
      response_input_ids?: string[];
      usage?: TurnUsage;
      round_usages?: RoundUsage[];
      context_window_tokens?: number;
    } & InboundTurnMetadata)
  | ({
      event: "turn_end";
      chat_id: string;
      read_state?: SessionReadState;
      read_cursor?: number;
      latency_ms?: number;
      usage?: TurnUsage;
      round_usages?: RoundUsage[];
      context_window_tokens?: number;
      goal_state?: GoalStateWsPayload;
      outcome?: "completed" | "failed" | "cancelled" | "interrupted";
      failure_kind?: string;
      failure_error_kind?: string;
      failure_attempts?: number;
      failure_message?: string;
    } & InboundTurnMetadata)
  | ({
      event: "goal_status";
      chat_id: string;
      status: "running" | "idle";
      started_at?: number;
    } & InboundTurnMetadata)
  | {
      event: "goal_state";
      chat_id: string;
      goal_state: GoalStateWsPayload;
    }
  | {
      event: "session_read_state";
      chat_id: string;
      state: SessionReadState;
    }
  | {
      event: "session_updated";
      chat_id: string;
      scope?: "metadata" | "thread" | string;
      workspace_scope?: WorkspaceScopePayload;
    }
  | { event: "sessions_changed" }
  | { event: "active_dialogues"; rows: ActiveDialogueRow[] }
  | {
      event: "sidebar_state_updated";
      state: SidebarStatePayload;
    }
  | import("../../../../packages/client-core/gateway-requests").GatewayReply
  | {
      event: "error";
      request_id?: string;
      chat_id?: string;
      detail?: string;
      reason?: string;
      turn_id?: string;
    };

type ThreadProjectionEventName =
  | "model_request"
  | "user_message"
  | "message"
  | "file_edit"
  | "delta"
  | "stream_end"
  | "reasoning_delta"
  | "reasoning_end"
  | "context_compaction"
  | "turn_end";

export type ThreadProjectionEvent = Extract<
  InboundEvent,
  { event: ThreadProjectionEventName }
> & {
  projection_id?: string;
  created_at_ms?: number;
  turn_seq?: number;
  projection_receipts?: Array<{ turn_id: string; ranges: Array<[number, number]> }>;
};

export type Outbound =
  | import("../../../../packages/client-core/gateway-requests").GatewayRequest
  | { type: "attach"; chat_id: string; include_streams?: true }
  | { type: "set_sidebar_state"; state: SidebarStatePayload }
  | { type: "get_active_dialogues" }
  | ({ type: "update_active_dialogue"; key: string } & ActiveDialogueIntent)
  | { type: "discard_temporary_chat"; chat_id: string }
  | { type: "set_workspace_scope"; chat_id: string; workspace_scope: WorkspaceScopePayload }
  | {
      type: "message";
      chat_id: string;
      content: string;
      locale?: string;
      media?: import("../../../../packages/client-events/attachments").AttachmentReference[];
      cli_apps?: OutboundCliAppMention[];
      mcp_presets?: OutboundMcpPresetMention[];
      session_mentions?: SessionMention[];
      quoted_context?: string;
      intent?: "create_automation";
      user_shell?: true;
      model_options?: SessionModelOptions;
      workspace_scope?: WorkspaceScopePayload;
      turn_id?: string;
      webui?: true;
    };
