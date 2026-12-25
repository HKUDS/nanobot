import { goto } from '$app/navigation'
import { resolve } from '$app/paths'
import { page } from '$app/state'

import { m } from '#lib/paraglide/messages.js'
import type { BoundTopic, Desk } from '#lib/state/desk.svelte.js'
import type { Host } from '#lib/state/host.svelte.js'
import type { Topics } from '#lib/state/topics.svelte.js'
import type { Topic } from '#lib/types/topic.js'

import { attempt } from './attempt.js'
import { topicLink } from './links.js'
import { offerUndo } from './undo.js'

/**
 * Still at work, or waiting for an answer.
 */
export function isBusy({ state }: Topic): boolean {
  return state === 'running' || state === 'stuck'
}

/**
 * Topics of a channel belong to it, and cannot be deleted from here.
 */
export function isOwn({ session }: Topic): boolean {
  return session.kind !== 'channel'
}

/**
 * The one that follows in the list, or the one before the last.
 */
function neighbour(topics: Topics, key: string, gone: readonly string[]) {
  const list = topics.listed
  const at = list.findIndex((topic) => topic.key === key)
  const others = [...list.slice(at + 1), ...list.slice(0, at).toReversed()]
  return others.find((topic) => !gone.includes(topic.key))
}

/**
 * When the topic on screen goes, the next one takes its place. Returns the
 * way back.
 */
function stepAside(topics: Topics, gone: readonly string[]): () => void {
  const topic = topics.byChat.get(page.params.id ?? '')
  if (!topic || !gone.includes(topic.key)) return () => undefined
  const next = neighbour(topics, topic.key, gone)
  const link = next ? topicLink(next.chatId) : resolve('/(app)')
  void goto(link, { replace: true })
  return () => {
    if (page.url.pathname !== link) return
    void goto(topicLink(topic.chatId), { replace: true })
  }
}

/**
 * Archives topics, or takes them out again. What is still at work stays.
 */
export async function archiveTopics(
  topics: Topics,
  list: readonly Topic[],
  archived: boolean,
): Promise<boolean> {
  const keys = list
    .filter((topic) => !archived || !isBusy(topic))
    .map(({ key }) => key)
  const count = keys.length
  if (count === 0) return false
  const back = stepAside(topics, archived ? keys : [])
  if (!(await attempt(() => topics.archive(keys, archived)))) {
    back()
    return false
  }
  offerUndo({
    title: archived
      ? m.topics_done_archived({ count })
      : m.topics_done_unarchived({ count }),
    undo: () => {
      void attempt(() => topics.archive(keys, !archived)).then(back)
    },
  })
  return true
}

/**
 * Deletes one for good. Automations made in the meantime are handed back.
 */
async function lose(host: Host, { topic, jobs }: BoundTopic) {
  let left: BoundTopic[] = []
  const done = await attempt(
    async () => {
      const ids = jobs.map(({ id }) => id)
      const bound = await host.topics.delete(topic.key, ids)
      if (bound.length > 0) left = [{ topic, jobs: bound }]
      else host.forget(topic.chatId)
    },
    m.topic_delete_failed({ title: topic.title }),
  )
  if (!done || left.length > 0) host.topics.hide([topic.key], false)
  return left
}

/**
 * Takes topics away at once, and deletes them when nobody asks for them
 * back.
 */
export function letGo(host: Host, desk: Desk, list: readonly BoundTopic[]) {
  const { topics } = host
  const keys = list.map(({ topic }) => topic.key)
  const back = stepAside(topics, keys)
  topics.hide(keys, true)
  offerUndo({
    title: m.topics_done_deleted({ count: keys.length }),
    undo: () => {
      topics.hide(keys, false)
      back()
    },
    lose: () => {
      void Promise.all(list.map((item) => lose(host, item))).then((all) => {
        const left = all.flat()
        if (left.length > 0) desk.question = { type: 'bound', topics: left }
      })
    },
  })
}

/**
 * Deletes topics. Those with automations are asked about first, since these
 * go too.
 */
export async function deleteTopics(
  host: Host,
  desk: Desk,
  list: readonly Topic[],
) {
  await host.automations.load()
  const all = list.filter(isOwn).map((topic) => ({
    topic,
    jobs: host.automations.of(topic.key),
  }))
  const free = all.filter(({ jobs }) => jobs.length === 0)
  const bound = all.filter(({ jobs }) => jobs.length > 0)
  if (free.length > 0) letGo(host, desk, free)
  if (bound.length > 0) desk.question = { type: 'bound', topics: bound }
}
