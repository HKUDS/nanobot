/**
 * One kind of news and whoever wants to hear it.
 */
export class Signal<T = void> {
  readonly #listeners = new Set<(value: T) => void>()

  on(listener: (value: T) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  emit(value: T) {
    for (const listener of this.#listeners) {
      try {
        listener(value)
      } catch (error) {
        // One listener must not keep the news from the others.
        console.error(error)
      }
    }
  }
}
