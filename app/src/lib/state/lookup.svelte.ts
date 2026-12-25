import type { Hit } from '#lib/api/search.js'

type Look = (
  text: string,
  signal: AbortSignal,
  onFound: (hits: readonly Hit[]) => void,
) => Promise<void>

const FEWEST_LETTERS = 2
/**
 * Between two letters of the same word.
 */
const PAUSE_MS = 220

/**
 * Looks for what is typed in what was said, as soon as the typing stops.
 * Made by the component that shows what is found.
 */
export class Lookup {
  hits = $state.raw<readonly Hit[]>([])
  looking = $state(false)

  constructor(
    query: () => string,
    private readonly look: Look,
  ) {
    $effect(() => {
      const text = query()
      const worth = text.length >= FEWEST_LETTERS
      this.hits = []
      this.looking = worth
      if (!worth) return
      const controller = new AbortController()
      const timer = setTimeout(
        () => void this.#run(text, controller.signal),
        PAUSE_MS,
      )
      return () => {
        clearTimeout(timer)
        controller.abort()
      }
    })
  }

  async #run(text: string, signal: AbortSignal) {
    try {
      await this.look(text, signal, (hits) => {
        if (!signal.aborted) this.hits = hits
      })
    } catch {
      // What was found so far stays, and typing on tries again.
    } finally {
      if (!signal.aborted) this.looking = false
    }
  }
}
