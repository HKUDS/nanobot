import { m } from '#lib/paraglide/messages.js'
import type { Desk } from '#lib/state/desk.svelte.js'
import type { Topic, TopicState } from '#lib/types/topic.js'

const NAMES: Record<TopicState, () => string> = {
  stuck: m.topic_state_stuck,
  running: m.topic_state_running,
  queued: m.topic_state_queued,
  unread: m.topic_state_unread,
  idle: () => '',
}

export function stateName(state: TopicState): string {
  return NAMES[state]()
}

/**
 * For a link to a topic: lets it be dragged onto the page, into another
 * order, or on a tag.
 */
export function carried({ chatId, title }: Topic, desk: Desk) {
  return {
    draggable: true,
    ondragstart: ({ dataTransfer }: DragEvent) => {
      desk.dragged = chatId
      dataTransfer?.setData('text/plain', title)
    },
    ondragend: () => {
      desk.dragged = undefined
    },
  }
}
