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

/**
 * Backend-owned contract for how a slash command affects WebUI turn state.
 *
 * - side_channel: returns control text without starting or ending an agent turn.
 * - finalize_active_turn: side-channel command that also closes the active UI turn.
 * - stop_active_turn: cancels the active turn; exact submits may be intercepted locally.
 * - agent_turn: always enters the normal agent path.
 * - agent_turn_with_args: no args is side-channel usage; args enter the agent path.
 */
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
      /** Oversized persisted activity detail, fetched only when the trace is expanded. */
      trace_detail?: UITraceDetail;
      /** Present when the frame is an agent breadcrumb (e.g. tool hint,
       * generic progress line) rather than a conversational reply. */
      kind?: "tool_hint" | "progress" | "reasoning";
      /** Server-measured turn wall time when this frame finishes an assistant reply. */
      latency_ms?: number;
      /** Lightweight provenance for proactive assistant messages. */
      source?: UIMessageSource;
      response_sources?: ResponseSource[];
      response_input_ids?: string[];
      /** Optional structured payload on progress frames (channel-specific). */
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
      /** On attach, cumulative text from this sequence through turn_seq. */
      text_from_seq?: number;
      stream_id?: string;
      /** Lightweight provenance for proactive streamed assistant messages. */
      source?: UIMessageSource;
      response_sources?: ResponseSource[];
      response_input_ids?: string[];
    } & InboundTurnMetadata)
  | ({
      event: "stream_end";
      chat_id: string;
      stream_id?: string;
      text?: string;
      /** Inclusive first turn sequence covered by this stream's cumulative text. */
      text_from_seq?: number;
      /** Lightweight provenance for proactive streamed assistant messages. */
      source?: UIMessageSource;
      response_sources?: ResponseSource[];
      response_input_ids?: string[];
      /** This answer segment ended, but the active agent turn will continue. */
      resuming?: boolean;
      /** The next answer segment continues this same assistant message. */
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
      /** Inputs being answered by this request; present on started when identified. */
      response_input_ids?: string[];
      usage?: TurnUsage;
      round_usages?: RoundUsage[];
      context_window_tokens?: number;
    } & InboundTurnMetadata)
  | ({
      event: "turn_end";
      chat_id: string;
      latency_ms?: number;
      usage?: TurnUsage;
      round_usages?: RoundUsage[];
      context_window_tokens?: number;
      /** Authoritative sustained-goal snapshot for this chat (same shape as ``goal_state`` events). */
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
      /** Turn executing (user message through agent loop). */
      status: "running" | "idle";
      /** Server ``time.time()`` when ``status`` is ``running``. */
      started_at?: number;
    } & InboundTurnMetadata)
  | {
      event: "goal_state";
      chat_id: string;
      goal_state: GoalStateWsPayload;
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
      /** Present when this error rejects a specific outbound WebUI turn. */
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
  /** Actual facts represented by a compacted HTTP projection event. */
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
      /** Marks messages sent by the embedded WebUI, without changing the
       * generic websocket protocol for other clients. */
      webui?: true;
    };
