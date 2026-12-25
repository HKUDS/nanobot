import { resolve } from '$app/paths'

import type { Project, TopicPlace } from '#lib/types/topic.js'

export function topicLink(chatId: string): string {
  return resolve('/(app)/t/[id]', { id: chatId })
}

/**
 * Where a project is. That of nanobot itself goes by the name of the first
 * page, so that is where it leads.
 */
export function projectLink({ id }: Project): string {
  return id === 'home' ? resolve('/(app)') : shelfLink({ project: id })
}

/**
 * Where all topics of a project or with a tag are.
 */
export function shelfLink(place: TopicPlace): string {
  return `${resolve('/(app)/topics')}?${new URLSearchParams({ ...place })}`
}
