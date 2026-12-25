import { createSubscriber } from 'svelte/reactivity'

/**
 * The time, for whoever shows how long ago something was. It only ticks
 * while someone looks.
 */
class Clock {
  readonly #subscribe: () => void

  constructor(private readonly everyMs: number) {
    this.#subscribe = createSubscriber((update) => {
      const timer = setInterval(update, this.everyMs)
      return () => {
        clearInterval(timer)
      }
    })
  }

  get now(): number {
    this.#subscribe()
    return Date.now()
  }
}

export const minutes = new Clock(20_000)
export const seconds = new Clock(1000)
export const tenths = new Clock(100)
