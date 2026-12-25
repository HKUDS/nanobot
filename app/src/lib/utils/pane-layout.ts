import type { WorkbenchLayout } from '#lib/types/workspaces.js'

export const MAX_PANES = 4

type Axis = 'x' | 'y'

/**
 * A part of the page, in shares of its width and height.
 */
export interface Box {
  x: number
  y: number
  width: number
  height: number
}

export interface Border {
  /**
   * Which of the ratios it stands for.
   */
  index: number
  axis: Axis
  /**
   * What lies on both sides of it.
   */
  box: Box
  ratio: number
}

interface Cut {
  boxes: Box[]
  borders: Border[]
}

const WHOLE: Box = { x: 0, y: 0, width: 1, height: 1 }
const HALF = 0.5
const MAIN = 0.62
/**
 * Neither side of a border gets less than this of both.
 */
const LEAST = 0.18

function halve(box: Box, axis: Axis, ratio: number): [Box, Box] {
  const size = axis === 'x' ? 'width' : 'height'
  const first = box[size] * ratio
  return [
    { ...box, [size]: first },
    { ...box, [axis]: box[axis] + first, [size]: box[size] - first },
  ]
}

/**
 * Cuts a box into a row of them, or across and down in turns. Each ratio is
 * a share of what is left.
 */
function cut(
  box: Box,
  way: Axis | 'turns',
  ratios: readonly number[],
  from = 0,
): Cut {
  const boxes: Box[] = []
  const borders: Border[] = []
  let rest = box
  for (const [at, ratio] of ratios.entries()) {
    const turn = at % 2 === 0 ? 'x' : 'y'
    const axis = way === 'turns' ? turn : way
    borders.push({ index: from + at, axis, box: rest, ratio })
    const [first, second] = halve(rest, axis, ratio)
    boxes.push(first)
    rest = second
  }
  return { boxes: [...boxes, rest], borders }
}

function even(count: number): number[] {
  return Array.from({ length: count - 1 }, (_, at) => 1 / (count - at))
}

/**
 * The largest first, and the others in a row beside it.
 */
function stack(ratios: readonly number[]): Cut {
  const [main = MAIN, ...others] = ratios
  const both = cut(WHOLE, 'x', [main])
  const [first = WHOLE, side = WHOLE] = both.boxes
  const row = cut(side, 'y', others, 1)
  return {
    boxes: [first, ...row.boxes],
    borders: [...both.borders, ...row.borders],
  }
}

function columnsOf(count: number): number {
  return Math.ceil(Math.sqrt(count))
}

/**
 * The last one takes the places that are left over.
 */
function grid(ratios: readonly number[], count: number): Cut {
  const wide = columnsOf(count)
  const across = cut(WHOLE, 'x', ratios.slice(0, wide - 1))
  const down = cut(WHOLE, 'y', ratios.slice(wide - 1), wide - 1)
  const boxes = Array.from({ length: count }, (_, at) => {
    const { x, width } = across.boxes[at % wide] ?? WHOLE
    const { y, height } = down.boxes[Math.floor(at / wide)] ?? WHOLE
    return { x, y, height, width: at === count - 1 ? 1 - x : width }
  })
  const last = down.boxes.at(-1) ?? WHOLE
  const height = count % wide === 0 ? 1 : last.y
  const borders = across.borders.map((border) => ({
    ...border,
    box: { ...border.box, height },
  }))
  return { boxes, borders: [...borders, ...down.borders] }
}

const LAYOUTS: Record<
  WorkbenchLayout,
  {
    ratios: (count: number) => number[]
    cut: (ratios: readonly number[], count: number) => Cut
  }
> = {
  'columns': { ratios: even, cut: (ratios) => cut(WHOLE, 'x', ratios) },
  'rows': { ratios: even, cut: (ratios) => cut(WHOLE, 'y', ratios) },
  'grid': {
    ratios: (count) => {
      const wide = columnsOf(count)
      return [...even(wide), ...even(Math.ceil(count / wide))]
    },
    cut: grid,
  },
  'main-stack': {
    ratios: (count) => [MAIN, ...even(count - 1)],
    cut: stack,
  },
  'bsp': {
    ratios: (count) => Array.from({ length: count - 1 }, () => HALF),
    cut: (ratios) => cut(WHOLE, 'turns', ratios),
  },
}

export function clampRatio(ratio: number): number {
  return Math.min(1 - LEAST, Math.max(LEAST, ratio))
}

/**
 * Where each pane goes, and the borders that can be moved. Ratios that are
 * not known yet are those that share the room evenly.
 */
export function arrange(
  layout: WorkbenchLayout,
  count: number,
  known: readonly number[],
): Cut & { ratios: readonly number[] } {
  if (count < 2) return { boxes: [WHOLE], borders: [], ratios: [] }
  const own = LAYOUTS[layout]
  const ratios = own
    .ratios(count)
    .map((ratio, at) => clampRatio(known[at] ?? ratio))
  return { ...own.cut(ratios, count), ratios }
}

function percent(share: number): string {
  return `${share * 100}%`
}

export function boxStyle({ x, y, width, height }: Box): string {
  return [
    `left: ${percent(x)}`,
    `top: ${percent(y)}`,
    `width: ${percent(width)}`,
    `height: ${percent(height)}`,
  ].join('; ')
}

/**
 * The line a border is moved by.
 */
export function borderStyle({ axis, box, ratio }: Border): string {
  const [, after] = halve(box, axis, ratio)
  return boxStyle({
    ...after,
    ...(axis === 'x' ? { width: 0 } : { height: 0 }),
  })
}
