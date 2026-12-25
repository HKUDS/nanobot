export type Ground = 'plain' | 'image' | 'grain' | 'tabby' | 'drift'
export type Effect = 'none' | 'dither' | 'dots'

/**
 * How the ground behind everything is drawn.
 */
export interface Look {
  ground: Ground
  effect: Effect
  /**
   * Pixels across one cell of the effect.
   */
  cell: number
  /**
   * From nothing to fully there, between 0 and 1.
   */
  strength: number
  /**
   * Pixels, for an image only.
   */
  blur: number
}

export interface BackdropStyle {
  blur: number
  veil: number
}

/**
 * An image the gateway keeps, named by what is in it.
 */
export interface UsedImage {
  id: string
  current: boolean
}
