import type {
  AttachedFile,
  Message,
  Quote,
  SessionModelOptions,
  Setting,
} from '#lib/types/draft.js'
import { joinQuotes, MOST_QUOTED } from '#lib/utils/quotes.js'
import { recall, remember } from '#lib/utils/storage.js'

const PREFIX = 'nanobot.draft.'
const QUEUE = 'nanobot.queue.'
const SAVE_AFTER_MS = 300

/**
 * What is being written for one topic. The words survive a reload; files
 * are too large for that. What waits to be sent stays with this tab, so
 * that no other sends it as well.
 */
export class Draft {
  files = $state.raw<readonly AttachedFile[]>([])
  quotes = $state.raw<readonly Quote[]>([])
  automation = $state(false)
  options = $state.raw<SessionModelOptions>()
  setting = $state.raw<Setting>({ private: false })
  /**
   * Messages that go one by one, each when the turn before it is over.
   */
  #queue = $state.raw<readonly Message[]>([])
  /**
   * The queue waits for the user, because the last turn did not end well.
   */
  held = $state(false)
  #recalled = false
  #text = $state('')
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly name: string,
    private readonly kept: () => boolean,
  ) {
    this.#text = recall(PREFIX + name, { text: '' }).text
    this.#queue = recall(
      QUEUE + name,
      { queue: [] as readonly Message[] },
      sessionStorage,
    ).queue
    this.#recalled = this.#queue.length > 0
    this.held = this.#recalled
  }

  get queue(): readonly Message[] {
    return this.#queue
  }

  set queue(next: readonly Message[]) {
    this.#queue = next
    this.#recalled = false
    const key = QUEUE + this.name
    if (next.length === 0 || !this.kept()) {
      sessionStorage.removeItem(key)
    } else if (!remember(key, { queue: next }, sessionStorage)) {
      const light = next.filter(({ files }) => files.length === 0)
      remember(key, { queue: light }, sessionStorage)
    }
  }

  /**
   * The turn that was going on before a reload still is, so what waits for
   * its end can go on waiting for it.
   */
  wake() {
    if (this.#recalled) this.held = false
    this.#recalled = false
  }

  get text(): string {
    return this.#text
  }

  set text(next: string) {
    this.#text = next
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      this.#save()
    }, SAVE_AFTER_MS)
  }

  readonly empty = $derived(
    this.#text.trim() === '' &&
      this.files.length === 0 &&
      this.quotes.length === 0,
  )

  /**
   * The gateway would drop the end of them without a word.
   */
  readonly overquoted = $derived(
    (joinQuotes(this.quotes)?.length ?? 0) > MOST_QUOTED,
  )

  clear() {
    this.files = []
    this.quotes = []
    this.automation = false
    this.text = ''
  }

  /**
   * Takes a message back to work on it again.
   */
  restore({ text, files, quotes, automation }: Message) {
    this.text = [this.#text.trim(), text].filter(Boolean).join('\n\n')
    this.files = [...this.files, ...files]
    this.quotes = [...this.quotes, ...quotes]
    this.automation ||= automation
  }

  quote(quote: Quote) {
    if (this.quotes.some(({ text }) => text === quote.text)) return
    this.quotes = [...this.quotes, quote]
  }

  unquote(quote: Quote) {
    this.quotes = this.quotes.filter((item) => item !== quote)
  }

  detach(id: string) {
    this.files = this.files.filter((file) => file.id !== id)
  }

  unqueue(id: string) {
    this.queue = this.queue.filter((message) => message.id !== id)
    if (this.queue.length === 0) this.held = false
  }

  #save() {
    const key = PREFIX + this.name
    // What is private leaves nothing behind.
    if (this.#text && this.kept()) remember(key, { text: this.#text })
    else localStorage.removeItem(key)
  }
}
