import { createSubscriber } from 'svelte/reactivity'

import type { Gateway } from '#lib/api/gateway.js'
import { cancelTask, fetchTasks } from '#lib/api/subagents.js'

import { ClientSubagentTasks } from '../../../../packages/client-core/client-subagent-tasks'
import {
  isActiveSubagentTask,
  type ObservedSubagentTask,
} from '../../../../packages/client-core/subagent-tasks'

/**
 * How many colours there are for them.
 */
const HUES = 3

type View = ReturnType<ClientSubagentTasks['view']>

/**
 * The subagents working for one topic. Read only while something shows
 * them.
 */
export class Crew {
  readonly #view: View
  readonly #subscribe: () => void

  constructor(store: ClientSubagentTasks, key: string, live: boolean) {
    // The gateway signs its own requests; the store only wants to know that
    // it may ask.
    this.#view = store.view(key, 'signed', live)
    this.#subscribe = createSubscriber((update) => {
      const off = this.#view.subscribe(update)
      this.#view.setReady(true)
      return () => {
        this.#view.setReady(false)
        off()
      }
    })
  }

  get tasks(): readonly ObservedSubagentTask[] {
    this.#subscribe()
    return this.#view.getSnapshot().tasks
  }

  get stopping(): string | null {
    this.#subscribe()
    return this.#view.getSnapshot().stoppingId
  }

  readonly working = $derived.by(() =>
    this.tasks.filter(isActiveSubagentTask),
  )

  /**
   * The colour of each, the same wherever it is seen. Those sent off
   * together differ, and every turn begins with the first.
   */
  readonly #hues = $derived.by(() => {
    const sorted = this.tasks.toSorted(
      (a, b) => a.created_at - b.created_at,
    )
    const turns = Map.groupBy(sorted, (task) => task.origin_turn_id)
    return new Map(
      [...turns.values()].flatMap((tasks) =>
        tasks.map(({ task_id: id }, index) => [
          id,
          `var(--crew-${(index % HUES) + 1})`,
        ]),
      ),
    )
  })

  hueOf(taskId: string): string {
    return this.#hues.get(taskId) ?? 'var(--crew-1)'
  }

  stop(taskId: string): Promise<void> {
    return this.#view.stop(taskId)
  }
}

/**
 * How long a task has been going, or took.
 */
export function taskMs(task: ObservedSubagentTask): number {
  const known = task.elapsed_seconds * 1000
  return task.state === 'running'
    ? known + performance.now() - task.observedAtMs
    : known
}

export function createCrews(gateway: Gateway): ClientSubagentTasks {
  return new ClientSubagentTasks({
    now: () => performance.now(),
    read: (_, key) => fetchTasks(gateway.http, key),
    cancel: (key, taskId) => cancelTask(gateway, key, taskId),
    watch: (key, live, refresh) => {
      if (!live) return () => {}
      const chatId = key.replace(/^websocket:/u, '')
      const offs = [
        gateway.thread.on(({ chatId: id, event }) => {
          if (id !== chatId || event.event !== 'session_updated') return
          if (event.scope === 'subagents') refresh()
        }),
        gateway.status.on((status) => {
          if (status === 'open') refresh()
        }),
      ]
      window.addEventListener('focus', refresh)
      return () => {
        for (const off of offs) off()
        window.removeEventListener('focus', refresh)
      }
    },
  })
}
