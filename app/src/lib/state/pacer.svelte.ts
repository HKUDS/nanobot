import type { Pace } from './preferences.svelte.js'

const STEP_MS = 32
/**
 * Whatever has piled up is shown within about this time.
 */
const CATCH_UP_MS = 420
const SLOWEST_PER_MS = 0.045
/**
 * More than this at once was not written just now, but missed.
 */
const FAR_BEHIND = 3000

const ENDS: Record<Pace, RegExp> = {
  letter: /[^\uD800-\uDBFF]/gu,
  word: /[\s\u3000-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/gu,
  phrase: /[\n.!?,;:\u3001\u3002\uFF01\uFF0C\uFF1A\uFF1B\uFF1F]/gu,
}

/**
 * A model writes in bursts. This lets the same text out evenly, faster when
 * more is waiting, so an answer flows instead of jumping.
 */
export class Pacer {
  #shown = $state('')
  #timer = 0
  #then = 0

  constructor(
    private readonly source: () => string,
    private readonly live: () => boolean,
    private readonly pace: () => Pace,
  ) {
    this.#shown = source()
    $effect(() => {
      if (this.source() !== this.#shown) this.#start()
    })
    $effect(() => () => {
      cancelAnimationFrame(this.#timer)
    })
  }

  get text(): string {
    return this.#shown
  }

  /**
   * Whether the end has been written, and shown.
   */
  readonly done = $derived.by(
    () => !this.live() && this.#shown === this.source(),
  )

  #start() {
    if (this.#timer) return
    this.#then = performance.now()
    this.#timer = requestAnimationFrame(this.#tick)
  }

  readonly #tick = (now: number) => {
    this.#timer = 0
    const passed = now - this.#then
    if (passed < STEP_MS) {
      this.#timer = requestAnimationFrame(this.#tick)
      return
    }
    this.#then = now
    this.#advance(Math.min(passed, 100))
    // Waiting for a word to end is waiting for more to be written.
    if (this.#shown.length < this.source().length) {
      this.#timer = requestAnimationFrame(this.#tick)
    }
  }

  #advance(ms: number) {
    const text = this.source()
    const waiting = text.length - this.#shown.length
    if (!text.startsWith(this.#shown) || waiting > FAR_BEHIND) {
      this.#shown = text
      return
    }
    const speed = Math.max(SLOWEST_PER_MS, waiting / CATCH_UP_MS)
    const next = this.#shown.length + Math.ceil(speed * ms)
    this.#shown = text.slice(0, this.#endAfter(text, next))
  }

  /**
   * The next place where it may stop.
   */
  #endAfter(text: string, from: number): number {
    if (from >= text.length && !this.live()) return text.length
    const end = ENDS[this.pace()]
    end.lastIndex = Math.max(0, from - 1)
    if (end.test(text)) return end.lastIndex
    return this.live() ? this.#shown.length : text.length
  }
}
