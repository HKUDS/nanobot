import { createContext } from 'svelte'

import type { Topic } from '#lib/types/topic.js'

export type TopicQuestion =
  | { type: 'rename'; topic: Topic }
  | { type: 'tags'; topic: Topic }
  | { type: 'delete'; topics: readonly Topic[] }

/**
 * What lies on top of the pages: the palette, the drawer on small screens,
 * and questions about a topic that can be asked from anywhere.
 */
export class Desk {
  palette = $state(false)
  drawer = $state(false)
  question = $state.raw<TopicQuestion>()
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
