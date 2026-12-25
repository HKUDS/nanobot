/**
 * Letters as they are on an old screen, five dots wide and seven high, from
 * the emptiest to the fullest. Drawn dot by dot they stay sharp at any
 * size, which a real font at this size does not.
 */
const GLYPHS = [
  ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
  ['.....', '.....', '.....', '.....', '.....', '..#..', '..#..'],
  ['.....', '.....', '..#..', '.....', '.....', '..#..', '.....'],
  ['.....', '.....', '.....', '.###.', '.....', '.....', '.....'],
  ['.....', '.....', '.##..', '#..#.', '..##.', '.....', '.....'],
  ['.....', '..#..', '..#..', '#####', '..#..', '..#..', '.....'],
  ['.....', '.....', '.####', '.....', '.####', '.....', '.....'],
  ['.....', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '.....'],
  ['.....', '.###.', '#...#', '#...#', '#...#', '.###.', '.....'],
  ['.....', '.###.', '....#', '.####', '#...#', '.####', '.....'],
  ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  ['.#.#.', '#####', '.#.#.', '.#.#.', '#####', '.#.#.', '.....'],
] as const

/**
 * A letter with the gap to the next one and to the next line.
 */
export const GLYPH = { width: 6, height: 8 } as const

/**
 * All of them side by side, one byte for each dot.
 */
export function glyphSheet(): {
  width: number
  height: number
  dots: Uint8Array
} {
  const width = GLYPHS.length * GLYPH.width
  const dots = new Uint8Array(width * GLYPH.height)
  for (const [index, rows] of GLYPHS.entries()) {
    for (const [y, row] of rows.entries()) {
      const start = y * width + index * GLYPH.width
      dots.set(
        Array.from(row, (dot) => (dot === '#' ? 255 : 0)),
        start,
      )
    }
  }
  return { width, height: GLYPH.height, dots }
}
