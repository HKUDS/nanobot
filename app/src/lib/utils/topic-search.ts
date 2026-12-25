import type { Topic } from '#lib/types/topic.js'

import { hasWords } from './words.js'

/**
 * Tells whether a topic has every word of what was typed.
 */
export function topicFinder(text: string): (topic: Topic) => boolean {
  return ({ title, preview, project, tags }) =>
    hasWords(text, [title, preview, project.name, ...tags])
}
