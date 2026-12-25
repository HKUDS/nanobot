/**
 * Context windows that models come with. Each is far larger than the one
 * before, so they are drawn at even distances.
 */
const WINDOWS = [
  8192, 16_384, 32_768, 65_536, 131_072, 200_000, 262_144, 400_000,
  1_000_000, 2_000_000,
]

/**
 * The usual ones, and the one a model has if that is another.
 */
export function windowStops(own: number): number[] {
  return [...new Set([...WINDOWS, own])].toSorted((a, b) => a - b)
}

const LEAST = Math.log2(4096)
const MOST = Math.log2(2_000_000)

/**
 * From 0 to 1: how large a window is next to the largest there are.
 */
export function windowShare(tokens: number): number {
  const share = (Math.log2(Math.max(1, tokens)) - LEAST) / (MOST - LEAST)
  return Math.min(1, Math.max(0.04, share))
}
