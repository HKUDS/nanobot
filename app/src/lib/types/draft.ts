import type {
  SessionModelOptions,
  WorkspaceScopePayload,
} from '../../../../packages/client-core/sessions'
import type { DraftAttachment } from '../../../../packages/client-events/attachments'
import type {
  OutboundCliAppMention,
  OutboundMcpPresetMention,
  SessionMention,
} from './messages.js'

export type FileKind = 'image' | 'video' | 'file'

export interface AttachedFile {
  id: string
  name: string
  kind: FileKind
  size: number
  /**
   * What the gateway gets: the file itself, or where it already has it.
   */
  source: DraftAttachment
  /**
   * An address to show it from, for pictures.
   */
  preview?: string
}

/**
 * Words taken from the conversation, and where they were.
 */
export interface Quote {
  text: string
  turnId?: string
  /**
   * A whole step, rather than some of the words.
   */
  stepId?: string
  /**
   * How many characters of the turn come before it, not counting spaces.
   */
  at?: number
}

/**
 * Something ready to be sent.
 */
export interface Message {
  id: string
  text: string
  files: readonly AttachedFile[]
  quotes: readonly Quote[]
  apps: readonly OutboundCliAppMention[]
  servers: readonly OutboundMcpPresetMention[]
  topics: readonly SessionMention[]
  automation: boolean
}

/**
 * How a message relates to what the agent is doing. It starts a turn, joins
 * the one going on, or is dealt with beside it.
 */
export type Manner = 'turn' | 'join' | 'aside'

/**
 * What a new topic starts with, besides its first message.
 */
export interface Setting {
  preset?: string
  scope?: WorkspaceScopePayload
  private: boolean
}

export type { SessionModelOptions }
