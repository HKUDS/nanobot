/**
 * Something read from the gateway and shown in more than one place. The old
 * copy stays until a new one is there.
 */
export class Shelf<T> {
  current = $state.raw<T>()
  loading = $state(false)
  problem = $state<unknown>()
  #asking: Promise<void> | undefined

  constructor(private readonly fetch: () => Promise<T>) {}

  /**
   * Reads it if nobody has yet.
   */
  want() {
    if (this.current === undefined) void this.load()
  }

  load(): Promise<void> {
    this.#asking ??= this.#read().finally(() => {
      this.#asking = undefined
    })
    return this.#asking
  }

  async #read() {
    this.loading = true
    try {
      this.current = await this.fetch()
      this.problem = undefined
    } catch (error) {
      this.problem = error
    } finally {
      this.loading = false
    }
  }
}
