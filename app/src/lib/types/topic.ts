import type { ChatSummary } from '../../../../packages/client-core/sessions'

/**
 * Why a topic deserves a look, most pressing first.
 */
export type TopicState = 'stuck' | 'running' | 'queued' | 'unread' | 'idle'

export interface Project {
  id: string
  name: string
  /**
   * A folder on the gateway, or nothing for topics from a channel.
   */
  path?: string
  channel?: string
}

export interface Topic {
  key: string
  chatId: string
  title: string
  preview: string
  state: TopicState
  project: Project
  pinned: boolean
  archived: boolean
  tags: readonly string[]
  updatedAt: number
  createdAt: number
  automations: number
  session: ChatSummary
}

/**
 * What the topics are arranged by.
 */
export type Lens = 'project' | 'time' | 'tag'

/**
 * What all topics on a shelf have in common.
 */
export interface TopicPlace {
  project?: string
  tag?: string
}

export interface TopicShelf {
  id: string
  title: string
  topics: readonly Topic[]
  /**
   * Missing when the shelf is only a part of the list, such as a day.
   */
  place?: TopicPlace
}

export interface TopicGroup {
  project: Project
  topics: Topic[]
  collapsed: boolean
}
