import { createContext } from 'svelte'
import { SvelteMap } from 'svelte/reactivity'

import type { Quote } from '#lib/types/draft.js'
import type { MarkdownFiles } from '#lib/types/markdown.js'
import { fileMenu } from '#lib/utils/file-menu.js'

import { Crew } from './crew.svelte.js'
import type { Draft } from './draft.svelte.js'
import type { Host } from './host.svelte.js'
import type { Thread } from './thread.svelte.js'
import type { Turn } from './turn.svelte.js'

/**
 * Something looked at beside the conversation.
 */
export type Sight =
  | { type: 'file'; path: string; line?: number }
  | { type: 'files'; turnId?: string }
  | { type: 'context'; requestId?: string }
  | { type: 'task'; taskId: string }
  | { type: 'tasks' }
  | { type: 'automations' }

/**
 * Somewhere in the conversation.
 */
export type Place =
  | { type: 'message'; id: string }
  | { type: 'step'; id: string }
  | { type: 'quote'; quote: Quote; before?: string }

/**
 * One topic on screen, with everything that belongs to looking at it rather
 * than to the topic.
 */
export class Room {
  /**
   * What is beside the conversation. The last one is on top; closing it
   * goes back to the one before.
   */
  sights = $state.raw<readonly Sight[]>([])
  /**
   * The message being rewritten.
   */
  editing = $state<string>()
  /**
   * Closing keeps what was open, to come back to.
   */
  aside = $state(false)
  /**
   * Where to go, until it is on screen.
   */
  place = $state.raw<Place>()
  /**
   * The turn being read.
   */
  reading = $state<string>()
  /**
   * Which work and which steps the user opened or closed. The others see to
   * themselves.
   */
  readonly worksOpen = new SvelteMap<string, boolean>()
  readonly stepsOpen = new SvelteMap<string, boolean>()
  /**
   * How often something was quoted here. Whoever sees it change can let the
   * user write about it.
   */
  quotings = $state(0)
  readonly crew: Crew

  get key(): string {
    return this.topic?.key ?? `websocket:${this.chatId}`
  }

  constructor(
    readonly host: Host,
    readonly chatId: string,
    readonly thread: Thread,
    /**
     * Where this one is looked at from: a subagent at work is a room inside
     * a room, in which nothing can be written.
     */
    readonly outer?: Room,
  ) {
    this.crew =
      outer?.crew ??
      new Crew(host.crews, this.key, !host.gateway.isTemporary(chatId))
  }

  get quiet(): boolean {
    return this.outer !== undefined
  }

  readonly sight = $derived(this.sights.at(-1))

  readonly topic = $derived.by(() =>
    this.host.topics.byChat.get(this.chatId),
  )

  readonly running = $derived.by(
    () =>
      this.host.run(this.chatId).active ||
      this.thread.last?.ended === false,
  )

  /**
   * How full the context was at the last request, from 0 to 1.
   */
  readonly filled = $derived.by(() => {
    const turn = this.thread.turns.findLast(
      ({ usage, window }) => usage?.context_tokens && window,
    )
    return turn ? turn.usage!.context_tokens! / turn.window! : undefined
  })

  readonly project = $derived.by(
    () => this.topic?.project.path ?? this.host.topics.home,
  )

  show(sight: Sight) {
    if (this.outer) {
      this.outer.show(sight)
      return
    }
    this.aside = true
    this.sights = [
      ...this.sights.filter((old) => !sameSight(old, sight)),
      sight,
    ]
  }

  /**
   * Starts afresh from here, with nothing to go back to.
   */
  turnTo(sight: Sight) {
    this.aside = true
    this.sights = [sight]
  }

  /**
   * Shows it, or puts it away if it is already on top.
   */
  toggle(sight: Sight) {
    if (this.aside && this.sight?.type === sight.type) this.aside = false
    else this.turnTo(sight)
  }

  toggleAside() {
    if (this.sights.length === 0) this.sights = [{ type: 'files' }]
    this.aside = !this.aside
  }

  back() {
    this.sights = this.sights.slice(0, -1)
  }

  closeAside() {
    this.aside = false
  }

  /**
   * Opens a step, and whatever it is folded away in, and goes there.
   */
  goToStep(turnId: string, id: string) {
    const work = this.thread.turns
      .find((turn) => turn.id === turnId)
      ?.workOf(id)
    if (work) this.worksOpen.set(work.id, true)
    this.stepsOpen.set(id, true)
    this.place = { type: 'step', id }
  }

  /**
   * Goes to where a quote is from. Of one that was sent only the words are
   * left, and they are somewhere before the message.
   */
  goToQuote(quote: Quote, before?: string) {
    const { turnId, stepId } = quote
    if (turnId && stepId) this.goToStep(turnId, stepId)
    else this.place = { type: 'quote', quote, before }
  }

  get draft(): Draft {
    return this.host.post.draft(this.chatId)
  }

  quote(quote: Quote) {
    this.draft.quote(quote)
    this.quotings += 1
  }

  readonly openFile = (path: string, line?: number) => {
    this.show({ type: 'file', path, line })
  }

  /**
   * What answers can do with the files they speak of.
   */
  readonly files: MarkdownFiles = {
    open: this.openFile,
    menu: (path) => fileMenu(this, path),
  }

  mention(path: string) {
    const { draft } = this
    draft.text = `${draft.text}${draft.text ? ' ' : ''}\`${path}\` `
  }

  /**
   * How many messages the user had sent before this turn. The gateway
   * counts them to know where to branch off.
   */
  messagesBefore(turn: Turn): number {
    const index = this.thread.turns.indexOf(turn)
    return this.thread.turns
      .slice(0, Math.max(0, index))
      .reduce(
        (count, { inputs }) => count + inputs.length,
        this.thread.offset,
      )
  }

  /**
   * Goes on from here in a new topic. What came later stays behind.
   */
  fork(turn: Turn): Promise<string> {
    const before = this.messagesBefore(turn) + turn.inputs.length
    return this.host.gateway.forkChat(this.chatId, before)
  }

  /**
   * Sends another version of a message. Everything after the old one goes.
   */
  async rewrite(inputId: string, text: string) {
    await this.host.gateway.mutate('chat.edit', {
      chat_id: this.chatId,
      text,
      turn_id: crypto.randomUUID(),
      source_id: inputId,
    })
    this.editing = undefined
  }
}

function sameSight(a: Sight, b: Sight): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export const [getRoom, setRoom] = createContext<() => Room>()
