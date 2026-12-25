import type { GoalState } from '../../../../packages/client-core/client-run-ledger'
import type { SessionHandle } from '../../../../packages/client-core/sessions'
import type { DraftAttachment } from '../../../../packages/client-events/attachments'

export type UITurnPhase =
  | 'user'
  | 'reasoning'
  | 'activity'
  | 'answer'
  | 'complete'
export type UIMediaKind = 'image' | 'video' | 'file'

export interface UIMediaAttachment {
  kind: UIMediaKind
  url?: string
  name?: string
  document?: string
}

export interface UIMessageSource {
  kind: 'cron' | 'local_trigger' | 'trigger' | (string & {})
  label?: string
}

export interface TurnUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  cached_tokens?: number
  cache_write_tokens?: number
  context_tokens?: number
  request_count?: number
  estimated_tokens?: number
  generation_ms?: number
  measured_completion_tokens?: number
  ttft_ms?: number
  timed_requests?: number
}

export type RoundUsage = TurnUsage

export interface ResponseSource {
  provider: string
  model: string
  preset: string
  fallback?: boolean
}

export interface UITraceDetail {
  ref: string
  bytes: number
  traceCount: number
}

export interface TriggerCommandResultInfo {
  id: string
  name: string
  command: string
}

export interface ContextGraphNode {
  path: string
  name: string
  state: 'loaded' | 'discovered'
  tokens: number
}

export interface ContextGraph {
  nodes: ContextGraphNode[]
  edges: { source: string; target: string }[]
}

export interface ContextInspection {
  graph: ContextGraph
  estimated_tokens: number
  context_window_tokens: number
}

export interface UICliAppAttachment {
  name: string
  display_name?: string
  category?: string
  entry_point?: string
  logo_url?: string | null
  brand_color?: string | null
}

export interface UIMcpPresetAttachment {
  name: string
  display_name?: string
  category?: string
  transport?: string
  status?: string
  configured?: boolean
  logo_url?: string | null
  brand_color?: string | null
}

export interface SessionMention {
  id?: string
  name: string
  session_key: string
  title: string
}

export interface UISessionMessage {
  message_id: string
  session: SessionHandle
}

export interface AgentUIBlob {
  kind: string
  data?: unknown
}

export type GoalStateWsPayload = GoalState

export interface ToolProgressEvent {
  version?: number
  phase?: 'start' | 'end' | 'error' | (string & {})
  call_id?: string
  batch_id?: string
  name?: string
  arguments?: unknown
  result?: unknown
  error?: unknown
  error_code?: string
  started_at_ms?: number
  elapsed_ms?: number
  files?: unknown[]
  embeds?: unknown[]
}

interface UIFileDiff {
  format: 'unified' | (string & {})
  context?: number
  truncated?: boolean
  text?: string
}

export interface UIFileEdit {
  version?: number
  call_id: string
  tool: string
  path: string
  absolute_path?: string
  phase?: 'start' | 'end' | 'error' | (string & {})
  added: number
  deleted: number
  approximate?: boolean
  status: 'editing' | 'done' | 'error'
  operation?: 'create' | 'edit' | 'delete' | (string & {})
  binary?: boolean
  error?: string
  pending?: boolean
  diff?: UIFileDiff
  turn_diff?: { added: number; deleted: number; diff?: UIFileDiff } | null
}

export type OutboundMedia = DraftAttachment

export type OutboundCliAppMention = UICliAppAttachment
export type OutboundMcpPresetMention = UIMcpPresetAttachment
