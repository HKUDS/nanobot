import { resolve } from '$app/paths'

import type { TopicPlace } from '#lib/types/topic.js'

export function topicLink(chatId: string): string {
  return resolve('/(app)/t/[id]', { id: chatId })
}

/**
 * Where all topics of a project or with a tag are.
 */
export function shelfLink(place: TopicPlace): string {
  return `${resolve('/(app)/topics')}?${new URLSearchParams({ ...place })}`
}
