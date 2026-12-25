/**
 * A part of the app that is only fetched once something needs it. Until
 * then `current` is undefined, and whoever read it is told when it is not.
 */
export class Lazy<T> {
  #value = $state.raw<T>()
  #asked = false
  #failed = $state(false)

  constructor(private readonly load: () => Promise<T>) {}

  get current(): T | undefined {
    if (!this.#asked) {
      this.#asked = true
      void this.#fetch()
    }
    return this.#value
  }

  /**
   * It could not be fetched, and is asked for again with `retry`.
   */
  get failed(): boolean {
    return this.#failed
  }

  retry() {
    this.#failed = false
    void this.#fetch()
  }

  async #fetch() {
    try {
      this.#value = await this.load()
    } catch {
      this.#failed = true
    }
  }
}
