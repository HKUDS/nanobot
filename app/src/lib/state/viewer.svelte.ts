/**
 * An image or a drawing to look at closely.
 */
export interface View {
  name: string
  src?: string
  /**
   * A drawing of our own, which stays sharp at any size.
   */
  svg?: string
}

class Viewer {
  open = $state(false)
  views = $state.raw<readonly View[]>([])
  at = $state(0)

  readonly current = $derived(this.views[this.at])

  show(views: readonly View[], at = 0) {
    this.views = views
    this.at = Math.max(0, at)
    this.open = true
  }

  /**
   * To the one after or before, and round again at the end.
   */
  step(by: number) {
    const { length } = this.views
    if (length > 0) this.at = (this.at + by + length) % length
  }
}

/**
 * One for the whole app, as only one thing can be looked at so closely.
 */
export const viewer = new Viewer()
