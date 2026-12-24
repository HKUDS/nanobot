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
   * The topic being dragged, so panes know what would be dropped on them.
   */
  dragged = $state<string>()
}

export const [getDesk, setDesk] = createContext<Desk>()
