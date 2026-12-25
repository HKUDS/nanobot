import { m } from '#lib/paraglide/messages.js'
import type { Lens, Topic, TopicShelf } from '#lib/types/topic.js'

import { dayName, monthName, startOfDay, startOfMonth } from './time.js'

const WEEK = 7 * 24 * 60 * 60_000

/**
 * Each of the last days, and then month by month.
 */
function byTime(topics: readonly Topic[]): TopicShelf[] {
  const recent = startOfDay(Date.now()) - WEEK
  const groups = Map.groupBy(topics, ({ updatedAt: at }) =>
    at > recent ? startOfDay(at) : startOfMonth(at),
  )
  return [...groups].map(([at, list]) => ({
    id: `time:${at}`,
    title: at > recent ? dayName(at) : monthName(at),
    topics: list,
  }))
}

/**
 * Home first and the others by name, so none moves when it is used.
 */
function byProject(topics: readonly Topic[]): TopicShelf[] {
  const groups = Map.groupBy(topics, ({ project }) => project.id)
  return [...groups]
    .map(([project, list]) => ({
      id: `project:${project}`,
      title: list[0]?.project.name ?? '',
      topics: list,
      place: { project },
    }))
    .toSorted(
      (a, b) =>
        Number(b.place.project === 'home') -
          Number(a.place.project === 'home') ||
        a.title.localeCompare(b.title),
    )
}

function byTag(topics: readonly Topic[]): TopicShelf[] {
  const names = new Set(topics.flatMap(({ tags }) => tags))
  const tagged = [...names].toSorted().map((tag) => ({
    id: `tag:${tag}`,
    title: tag,
    topics: topics.filter(({ tags }) => tags.includes(tag)),
    place: { tag },
  }))
  const rest = topics.filter(({ tags }) => tags.length === 0)
  if (rest.length === 0) return tagged
  return [
    ...tagged,
    { id: 'untagged', title: m.topics_untagged(), topics: rest },
  ]
}

const LENSES: Record<Lens, (topics: readonly Topic[]) => TopicShelf[]> = {
  project: byProject,
  time: byTime,
  tag: byTag,
}

export function shelvesOf(
  topics: readonly Topic[],
  lens: Lens,
): TopicShelf[] {
  return LENSES[lens](topics)
}
