import { createContext } from 'svelte'

import type { SessionAutomationJob } from '#lib/types/automations.js'
import type { Project, Topic } from '#lib/types/topic.js'

/**
 * A topic to be deleted, and the automations that go with it.
 */
export interface BoundTopic {
  topic: Topic
  jobs: readonly SessionAutomationJob[]
}

export type TopicQuestion =
  | { type: 'rename'; topic: Topic }
  | { type: 'tags'; topics: readonly Topic[] }
  | { type: 'project'; project: Project }
  | { type: 'bound'; topics: readonly BoundTopic[] }

/**
 * What lies on top of the pages: the palette, the sheet with everything in
 * reach, and questions about a topic that can be asked from anywhere.
 */
export class Desk {
  palette = $state(false)
  panel = $state(false)
  /**
   * The topic being searched, by its chat.
   */
  finding = $state<string>()
  question = $state.raw<TopicQuestion>()
  /**
   * The conversation last looked at, to go back to from any other page.
   */
  last = $state<string>()
  /**
   * The topic being dragged, so the page knows what would be dropped on it.
   */
  dragged = $state<string>()
  /**
   * Opens a topic beside the one on screen, while there is one.
   */
  openBeside = $state.raw<(chatId: string) => void>()
}

export const [getDesk, setDesk] = createContext<Desk>()
