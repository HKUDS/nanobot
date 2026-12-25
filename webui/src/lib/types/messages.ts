import type {
  ContextCompaction, RetryStatus as WireRetryStatus,
} from "../../../../packages/client-events/notifications";
import type { SessionHandle } from "../../../../packages/client-core/sessions";
import type { AppListing } from "./apps";

type WireKey<K extends string> = K extends `${infer Head}${infer Tail}`
  ? `${Head extends Lowercase<Head> ? Head : `_${Lowercase<Head>}`}${WireKey<Tail>}`
  : K;

// Only the field names change on the wire. Nested values retain their own contracts.
export type WireFields<T> = { [K in keyof T as WireKey<K & string>]: T[K] };

type Role = "user" | "assistant" | "tool" | "system";

type MessageKind = "message" | "trace" | "compaction" | "turn_stopped";

export interface UIContextCompaction extends ContextCompaction {
  contextSnapshot?: ContextSnapshot;
  turnSeq?: number;
  announce?: boolean;
}

export type UITurnPhase = "user" | "reasoning" | "activity" | "answer" | "complete";
export type MessageDeliveryStatus = "sending" | "accepted" | "failed";
export type InputProcessingStatus = "pending" | "consumed";
export type MessageDeliveryErrorKind =
  | "message_too_big"
  | "workspace_scope_rejected"
  | "turn_rejected";

export interface UIImage {
  url?: string;
  name?: string;
}

export type UIMediaKind = import("../../../../packages/client-events/attachments").LocalAttachment["kind"];

export interface UIMediaAttachment extends UIImage {
  kind: UIMediaKind;
  document?: string;
}

export interface UIMessageSource { kind: "cron" | "local_trigger" | "trigger" | string; label?: string; }

export interface TurnUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  context_tokens?: number;
  request_count?: number;
  estimated_tokens?: number;
  generation_ms?: number;
  measured_completion_tokens?: number;
  ttft_ms?: number;
  timed_requests?: number;
}

export type RoundUsage = TurnUsage;

export interface ResponseSource {
  provider: string;
  model: string;
  preset: string;
  fallback?: boolean;
}

export interface UITraceDetail {
  ref: string;
  bytes: number;
  traceCount: number;
}

export interface RetryStatus extends WireRetryStatus {
  next_retry_at?: number;
  turn_id?: string;
}
export interface TriggerCommandResultInfo {
  id: string;
  name: string;
  command: string;
}


export interface UIMessage {
  id: string;
  role: Role;
  content: string;
  renderAs?: "text";
  sideChannel?: true;
  responseSources?: ResponseSource[];
  inputId?: string;
  responseInputIds?: string[];
  kind?: MessageKind;
  isStreaming?: boolean;
  answerClosed?: boolean;
  createdAt: number;
  traces?: string[];
  toolEvents?: ToolProgressEvent[];
  traceDetail?: UITraceDetail;
  fileEdits?: UIFileEdit[];
  activitySegmentId?: string;
  activityKind?: "model";
  compaction?: UIContextCompaction;
  announceStop?: true;
  images?: UIImage[];
  media?: UIMediaAttachment[];
  cliApps?: UICliAppAttachment[];
  mcpPresets?: UIMcpPresetAttachment[];
  sessionMentions?: SessionMention[];
  reasoning?: string;
  reasoningStreaming?: boolean;
  latencyMs?: number;
  completedAt?: number;
  usage?: TurnUsage;
  roundUsages?: RoundUsage[];
  contextWindowTokens?: number;
  source?: UIMessageSource;
  sessionMessage?: UISessionMessage;
  turnId?: string;
  turnPhase?: UITurnPhase;
  turnSeq?: number;
  projectionStartSeq?: number;
  streamId?: string;
  reasoningStreamId?: string;
  deliveryStatus?: MessageDeliveryStatus;
  processingStatus?: InputProcessingStatus;
  deliveryErrorKind?: MessageDeliveryErrorKind;
  deliveryErrorDetail?: string;
}

export interface ContextGraphNode {
  path: string;
  name: string;
  state: "loaded" | "discovered";
  tokens: number;
}

export interface ContextGraph {
  nodes: ContextGraphNode[];
  edges: { source: string; target: string }[];
}

export interface ContextInspection {
  graph: ContextGraph;
  estimated_tokens: number;
  context_window_tokens: number;
}

type SnapshotUsage = Pick<UIMessage, "turnSeq" | "usage" | "contextWindowTokens">;

export interface ContextSnapshot extends SnapshotUsage {
  estimatedTokens?: number;
  id: string;
  graph: ContextGraph;
}

export interface UIModelRequestSnapshot extends SnapshotUsage, Pick<UIMessage, "createdAt" | "completedAt" | "roundUsages"> {
  contextSnapshots?: ContextSnapshot[];
  runId: string;
  sequence: number;
  retiredRunIds: string[];
  usageTurnSeq?: number;
  ended?: boolean;
}

interface AppAttachment extends Partial<Pick<AppListing, "display_name" | "category" | "logo_url" | "brand_color">> {
  name: string;
}

export interface UICliAppAttachment extends AppAttachment {
  entry_point?: string;
}

export interface UIMcpPresetAttachment extends AppAttachment {
  transport?: string;
  status?: string;
  configured?: boolean;
}

export interface SessionMention {
  id?: string;
  name: string;
  session_key: string;
  title: string;
}

export interface UISessionMessage {
  message_id: string;
  session: SessionHandle;
}

export interface AgentUIBlob {
  kind: string;
  data?: unknown;
}

export type GoalStateWsPayload = import("../../../../packages/client-core/client-run-ledger").GoalState;

export interface ToolProgressEvent {
  version?: number;
  phase?: "start" | "end" | "error" | string;
  call_id?: string;
  batch_id?: string;
  name?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
  error_code?: string;
  started_at_ms?: number;
  elapsed_ms?: number;
  files?: unknown[];
  embeds?: unknown[];
}

export interface UIFileDiff {
  format: "unified" | string;
  context?: number;
  truncated?: boolean;
  text?: string;
}

interface FileChange {
  added: number;
  deleted: number;
  diff?: UIFileDiff;
}

export interface UIFileEdit extends FileChange, Pick<ToolProgressEvent, "version" | "phase"> {
  call_id: string;
  tool: string;
  path: string;
  absolute_path?: string;
  approximate?: boolean;
  status: "editing" | "done" | "error";
  operation?: "create" | "edit" | "delete" | string;
  binary?: boolean;
  error?: string;
  pending?: boolean;
  turn_diff?: FileChange | null;
}

export type OutboundMedia = import("../../../../packages/client-events/attachments").DraftAttachment;

export type OutboundCliAppMention = UICliAppAttachment;
export type OutboundMcpPresetMention = UIMcpPresetAttachment;
