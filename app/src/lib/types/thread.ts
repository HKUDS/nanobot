import type { WaitingState } from './agent.js'
import type {
  ContextGraph,
  ResponseSource,
  SessionMention,
  TurnUsage,
  UICliAppAttachment,
  UIFileEdit,
  UIMcpPresetAttachment,
  UIMediaAttachment,
  UIMessageSource,
  UISessionMessage,
} from './messages.js'

export type StepState = 'running' | 'done' | 'failed'

/**
 * Something the agent thought before it acted.
 */
export interface Thought {
  type: 'thought'
  id: string
  text: string
  state: StepState
  startedAt: number
  ms: number
}

/**
 * One tool call, from the moment it starts.
 */
export interface ToolStep {
  type: 'tool'
  id: string
  name: string
  args: Record<string, unknown>
  result?: string
  error?: string
  edits: UIFileEdit[]
  state: StepState
  startedAt: number
  ms: number
}

/**
 * A line of progress in the agent's own words.
 */
export interface Remark {
  type: 'remark'
  id: string
  text: string
  state: StepState
  startedAt: number
  ms: number
}

/**
 * Steps the gateway left out of the page because they are large.
 */
export interface Withheld {
  type: 'withheld'
  id: string
  ref: string
  count: number
  state: StepState
  startedAt: number
  ms: number
}

export type Step = Thought | ToolStep | Remark | Withheld

export interface Work {
  type: 'work'
  id: string
  steps: Step[]
}

export interface Answer {
  type: 'answer'
  id: string
  text: string
  live: boolean
  /**
   * Shown exactly as written, without Markdown.
   */
  plain?: boolean
  /**
   * The reply to a command, not part of the conversation.
   */
  aside?: boolean
  media: UIMediaAttachment[]
  source?: UIMessageSource
  sources?: ResponseSource[]
  /**
   * The part of the turn it was written in, first and last piece.
   */
  from: number
  through: number
}

export type Delivery = 'sending' | 'sent' | 'waiting' | 'failed'

export interface Input {
  type: 'input'
  id: string
  text: string
  at: number
  delivery: Delivery
  problem?: string
  quote?: string
  media: UIMediaAttachment[]
  apps: UICliAppAttachment[]
  servers: UIMcpPresetAttachment[]
  topics: SessionMention[]
  from?: UISessionMessage
}

export interface Compaction {
  type: 'compaction'
  id: string
  phase: 'started' | 'succeeded' | 'failed' | 'cancelled'
  reason?: string
}

export type Block = Work | Answer | Input | Compaction

export interface ModelRequest {
  id: string
  at: number
  phase: string
  usage?: TurnUsage | null
  window?: number
  graph?: ContextGraph
}

export type Outcome = 'completed' | 'failed' | 'cancelled' | 'interrupted'

export interface TurnFailure {
  kind?: string
  error?: string
  attempts?: number
  message?: string
}

/**
 * What the agent is waiting for before it can go on.
 */
export interface Waiting {
  state: WaitingState
  attempt: number
  attempts?: number
  reason: string
  until?: number
}
