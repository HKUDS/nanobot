import { fetchPrompts } from '#lib/api/thread.js'
import { plainLine } from '#lib/utils/plain.js'

import type { Room } from './room.svelte.js'
import { Shelf } from './shelf.svelte.js'
import type { Turn } from './turn.svelte.js'

/**
 * Something asked in a topic, and how the answer begins.
 */
export interface Entry {
  id: string
  turnId: string
  at: number
  asked: string
  answered: string
  live: boolean
}

/**
 * No more of it fits on a line.
 */
const LENGTH = 200

function line(text = ''): string {
  return plainLine(text.slice(0, LENGTH))
}

function entryOf(turn: Turn): Entry[] {
  const [first] = turn.inputs
  if (!first) return []
  return [
    {
      id: first.id,
      turnId: turn.id,
      at: first.at,
      asked: line(first.text),
      answered: line(turn.answer?.text),
      live: !turn.ended,
    },
  ]
}

/**
 * Everything asked in a topic. The gateway knows all of it, also what is
 * not read yet, and what it does not know yet is on screen.
 */
export class Contents {
  readonly #stored: Shelf<Entry[]>

  constructor(private readonly room: Room) {
    this.#stored = new Shelf(() => this.#read())
  }

  async #read(): Promise<Entry[]> {
    const { topic, host } = this.room
    if (!topic) return []
    const { prompts } = await fetchPrompts(host.gateway.http, topic.key)
    return prompts.map((prompt) => ({
      id: prompt.inputId ?? prompt.id,
      turnId: prompt.turnId,
      at: prompt.createdAt,
      asked: line(prompt.preview),
      answered: line(prompt.answerPreview),
      live: false,
    }))
  }

  refresh() {
    void this.#stored.load()
  }

  readonly entries = $derived.by(() => {
    const here = this.room.thread.turns.flatMap(entryOf)
    const live = new Set(here.filter((e) => e.live).map((e) => e.turnId))
    const stored = this.#stored.current ?? []
    const known = new Set(stored.map(({ turnId }) => turnId))
    return [
      ...stored.map((entry) => ({
        ...entry,
        live: live.has(entry.turnId),
      })),
      ...here.filter(({ turnId }) => !known.has(turnId)),
    ].toSorted((a, b) => a.at - b.at)
  })
}
