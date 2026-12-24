import { createContext } from 'svelte'

import type { Host } from './host.svelte.js'
import type { Thread } from './thread.svelte.js'
import type { Turn } from './turn.svelte.js'

/**
 * Something looked at beside the conversation.
 */
export type Sight =
  | { type: 'file'; path: string; line?: number }
  | { type: 'files' }
  | { type: 'changes'; turnId?: string }
  | { type: 'context'; requestId?: string }
  | { type: 'task'; taskId: string }
  | { type: 'tasks' }
  | { type: 'automations' }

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

  constructor(
    readonly host: Host,
    readonly chatId: string,
    readonly thread: Thread,
    /**
     * Nothing can be written here, only read.
     */
    readonly quiet = false,
  ) {}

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
    this.sights = [
      ...this.sights.filter((old) => !sameSight(old, sight)),
      sight,
    ]
  }

  /**
   * Shows it, or puts it away if it is already on top.
   */
  toggle(sight: Sight) {
    const top = this.sight
    if (top && top.type === sight.type) this.sights = []
    else this.sights = [sight]
  }

  back() {
    this.sights = this.sights.slice(0, -1)
  }

  closeAside() {
    this.sights = []
  }

  readonly openFile = (path: string, line?: number) => {
    this.show({ type: 'file', path, line })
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
