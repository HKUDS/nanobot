import { m } from '#lib/paraglide/messages.js'
import type { Project, Topic } from '#lib/types/topic.js'

import { stateName } from './topic-state.js'
import { hasWords, wordsOf } from './words.js'

type Test = (topic: Topic) => boolean

/**
 * Words that ask for topics in a certain state, whatever they are about.
 */
const STATES: Record<string, { name: () => string; test: Test }> = {
  'is:waiting': {
    name: () => stateName('stuck'),
    test: ({ state }) => state === 'stuck',
  },
  'is:working': {
    name: () => stateName('running'),
    test: ({ state }) => state === 'running' || state === 'queued',
  },
  'is:new': {
    name: () => stateName('unread'),
    test: ({ state }) => state === 'unread',
  },
  'is:pinned': { name: m.topics_pinned, test: ({ pinned }) => pinned },
  'is:archived': {
    name: m.topics_archived,
    test: ({ archived }) => archived,
  },
}

const IN = 'in:'

/**
 * A name as one word, since a space would end it.
 */
function wordFor(name: string): string {
  return name.toLowerCase().replaceAll(/\s+/gu, '-')
}

function testFor(word: string): Test | undefined {
  if (!word.startsWith(IN)) return STATES[word]?.test
  const name = word.slice(IN.length)
  return ({ project }) => wordFor(project.name).includes(name)
}

/**
 * What was typed to find a topic: the words it should have, and those that
 * narrow down where to look.
 */
export function readSearch(typed: string) {
  const words = wordsOf(typed)
  const tests = words.flatMap((word) => testFor(word) ?? [])
  const text = words.filter((word) => !testFor(word)).join(' ')
  return {
    text,
    narrow: tests.length > 0,
    fits: (topic: Topic) => tests.every((test) => test(topic)),
  }
}

/**
 * Tells whether a topic has every word of what was typed.
 */
export function topicFinder(typed: string): Test {
  const { text, fits } = readSearch(typed)
  return (topic) =>
    fits(topic) &&
    hasWords(text, [
      topic.title,
      topic.preview,
      topic.project.name,
      ...topic.tags,
    ])
}

/**
 * The ways to narrow a search, with the word for each.
 */
export function narrowings(projects: readonly Project[]) {
  return [
    ...Object.entries(STATES).map(([word, { name }]) => ({
      word,
      name: name(),
    })),
    ...projects.map(({ name }) => ({ word: IN + wordFor(name), name })),
  ]
}
