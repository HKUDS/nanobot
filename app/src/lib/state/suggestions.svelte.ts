import { m } from '#lib/paraglide/messages.js'
import { getLocale } from '#lib/paraglide/runtime.js'
import type { SlashCommand } from '#lib/types/events.js'
import { recall, remember } from '#lib/utils/storage.js'

import { commandLabel } from '../../../../packages/client-events/command-result'
import type { Host } from './host.svelte.js'

export type SuggestionKind = 'command' | 'skill' | 'topic' | 'app' | 'model'

export interface Suggestion {
  id: string
  kind: SuggestionKind
  label: string
  detail: string
  /**
   * What it is typed as, and what takes the place of what was typed.
   */
  name: string
  insert: string
}

interface Query {
  sign: string
  word: string
  start: number
  end: number
}

const RECENT = 'nanobot.recent-commands'
const RECENT_KEPT = 5
const SHOWN = 24

const OPENERS: [string, RegExp][] = [
  ['model', /^\/model (?<word>[\w.-]*)$/u],
  ['/', /^\/(?<word>\S*)$/u],
  ['$', /(?<=^|\s)\$(?<word>[\w-]*)$/u],
  ['@', /(?<=^|[\s([{,，、;；:：!?！？。])@(?<word>[\p{L}\p{N}_-]*)$/u],
]

/**
 * What is being typed at the caret, if it is the beginning of a name.
 */
function queryAt(text: string, caret: number): Query | undefined {
  const before = text.slice(0, caret)
  const found = OPENERS.map(([sign, pattern]) => ({
    sign,
    word: pattern.exec(before)?.groups?.word,
  })).find(({ word }) => word !== undefined)
  if (!found) return undefined
  const { sign, word = '' } = found
  const start = sign === 'model' ? 0 : caret - word.length - 1
  return { sign, word: word.toLowerCase(), start, end: caret }
}

/**
 * How well a name fits, the lowest first, or nothing if it does not.
 */
function rankOf({ name, label, detail }: Suggestion, word: string) {
  const fits = [
    name.toLowerCase() === word,
    name.toLowerCase().startsWith(word),
    name.toLowerCase().includes(word),
    label.toLowerCase().includes(word),
    detail.toLowerCase().includes(word),
  ]
  return fits.indexOf(true)
}

function commandOf(command: SlashCommand): Suggestion {
  const locale = getLocale()
  const { command: name, title, description, argHint } = command
  return {
    id: name,
    kind: 'command',
    name: name.slice(1),
    label: commandLabel(name, 'title', locale) ?? title,
    detail: commandLabel(name, 'description', locale) ?? description,
    insert: argHint ? `${name} ` : name,
  }
}

/**
 * Finishes what the user begins to type: a command, a skill, or the name of
 * something to bring in.
 */
export class Suggestions {
  text = $state('')
  caret = $state(0)
  index = $state(0)
  #closed = $state<string>()
  #recent = $state.raw(recall(RECENT, { names: '' }).names.split(' '))

  constructor(private readonly host: Host) {}

  readonly #query = $derived(queryAt(this.text, this.caret))

  /**
   * Stays the same while one name is being typed.
   */
  readonly #place = $derived(
    this.#query && `${this.#query.sign}${this.#query.start}`,
  )

  readonly #sources: Record<string, () => Suggestion[]> = {
    '/': () => this.#commands(),
    '$': () => this.#skills(),
    '@': () => [...this.#apps(), ...this.#topics()],
    'model': () => this.#models(),
  }

  readonly items = $derived.by(() =>
    this.#query && this.#place !== this.#closed
      ? this.#find(this.#query)
      : [],
  )

  /**
   * Everything a sign and a name can stand for.
   */
  readonly names = $derived.by(() =>
    [...this.#skills(), ...this.#apps(), ...this.#topics()].map(
      ({ insert }) => insert.toLowerCase(),
    ),
  )

  readonly open = $derived(this.items.length > 0)

  readonly current = $derived(
    this.items[Math.min(this.index, this.items.length - 1)],
  )

  #find({ sign, word }: Query): Suggestion[] {
    const all = this.#sources[sign]?.() ?? []
    const found = word ? this.#byFit(all, word) : this.#byUse(all)
    return found.slice(0, SHOWN)
  }

  look(text: string, caret: number) {
    if (text !== this.text) this.index = 0
    this.text = text
    this.caret = caret
    if (!this.#place) this.#closed = undefined
  }

  move(by: number) {
    const { length } = this.items
    this.index = (this.index + by + length) % length
  }

  close() {
    this.#closed = this.#place
  }

  /**
   * The draft with the name in it, and where to go on writing.
   */
  take(item: Suggestion): { text: string; caret: number } {
    const { start, end } = this.#query ?? {
      start: this.text.length,
      end: this.text.length,
    }
    this.#remember(item)
    const rest = this.text.slice(end)
    const spaced = item.kind === 'command' || /^\s/u.test(rest)
    const insert = spaced ? item.insert : `${item.insert} `
    return {
      text: this.text.slice(0, start) + insert + rest,
      caret: start + insert.length,
    }
  }

  #remember({ kind, id }: Suggestion) {
    if (kind !== 'command' && kind !== 'skill') return
    this.#recent = [
      id,
      ...this.#recent.filter((name) => name !== id),
    ].slice(0, RECENT_KEPT)
    remember(RECENT, { names: this.#recent.join(' ') })
  }

  #byFit(items: Suggestion[], word: string): Suggestion[] {
    return items
      .map((item) => ({ item, rank: rankOf(item, word) }))
      .filter(({ rank }) => rank >= 0)
      .toSorted((a, b) => a.rank - b.rank)
      .map(({ item }) => item)
  }

  #byUse(items: Suggestion[]): Suggestion[] {
    const place = ({ id }: Suggestion) => {
      const index = this.#recent.indexOf(id)
      return index < 0 ? RECENT_KEPT : index
    }
    return items.toSorted((a, b) => place(a) - place(b))
  }

  #commands(): Suggestion[] {
    const commands = this.host.catalog.commands.current ?? []
    return commands
      .map(commandOf)
      .filter(({ name }) => this.#query?.word !== '' || name !== 'restart')
  }

  #skills(): Suggestion[] {
    return this.host.catalog.usableSkills.map(({ name, description }) => ({
      id: `$${name}`,
      kind: 'skill',
      name,
      label: name,
      detail: description,
      insert: `$${name}`,
    }))
  }

  #apps(): Suggestion[] {
    const { usableApps, usableServers } = this.host.catalog
    return [...usableApps, ...usableServers].map((app) => ({
      id: `app:${app.name}`,
      kind: 'app',
      name: app.name,
      label: app.display_name,
      detail: app.description,
      insert: `@${app.name}`,
    }))
  }

  #topics(): Suggestion[] {
    return this.host.topics.all.flatMap(
      ({ key, title, session, project }) => {
        const name = session.handle?.name
        if (!name) return []
        return [
          {
            id: key,
            kind: 'topic' as const,
            name,
            label: title,
            detail: project.name,
            insert: `@${name}`,
          },
        ]
      },
    )
  }

  #models(): Suggestion[] {
    return this.host.models.map(
      ({ name, model, is_default: standard }) => ({
        id: `model:${name}`,
        kind: 'model',
        name,
        label: standard ? m.model_default() : name,
        detail: model,
        insert: `/model ${name}`,
      }),
    )
  }
}
