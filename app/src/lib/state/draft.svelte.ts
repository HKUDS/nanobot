import type {
  AttachedFile,
  Message,
  SessionModelOptions,
  Setting,
} from '#lib/types/draft.js'
import { recall, remember } from '#lib/utils/storage.js'

const PREFIX = 'nanobot.draft.'
const SAVE_AFTER_MS = 300

/**
 * What is being written for one topic. The words survive a reload; files
 * are too large for that.
 */
export class Draft {
  files = $state.raw<readonly AttachedFile[]>([])
  quotes = $state.raw<readonly string[]>([])
  automation = $state(false)
  options = $state.raw<SessionModelOptions>()
  setting = $state.raw<Setting>({ private: false })
  /**
   * Messages that go one by one, each when the turn before it is over.
   */
  queue = $state.raw<readonly Message[]>([])
  /**
   * The queue waits for the user, because the last turn did not end well.
   */
  held = $state(false)
  #text = $state('')
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly name: string,
    private readonly kept: () => boolean,
  ) {
    this.#text = recall(PREFIX + name, { text: '' }).text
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

  quote(text: string) {
    if (!this.quotes.includes(text)) this.quotes = [...this.quotes, text]
  }

  unquote(text: string) {
    this.quotes = this.quotes.filter((quote) => quote !== text)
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
