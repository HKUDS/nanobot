/**
 * A part of the app that is only fetched once something needs it. Until
 * then `current` is undefined, and whoever read it is told when it is not.
 */
export class Lazy<T> {
  #value = $state.raw<T>()
  #asked = false

  constructor(private readonly load: () => Promise<T>) {}

  get current(): T | undefined {
    if (!this.#asked) {
      this.#asked = true
      void this.#fetch()
    }
    return this.#value
  }

  async #fetch() {
    try {
      this.#value = await this.load()
    } catch {
      // Offline for a moment. What needs it stays plain until next time.
      this.#asked = false
    }
  }
}
