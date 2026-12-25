import type { Topic } from '#lib/types/topic.js'

/**
 * Tells whether a topic has every word of what was typed.
 */
export function topicFinder(text: string): (topic: Topic) => boolean {
  const words = text.toLowerCase().split(/\s+/u).filter(Boolean)
  return ({ title, preview, project, tags }) => {
    const known = [title, preview, project.name, ...tags]
      .join(' ')
      .toLowerCase()
    return words.every((word) => known.includes(word))
  }
}
