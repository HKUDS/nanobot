/**
 * Draws text as a QR code: bytes, with the middle level of repair. Written
 * out here since it is small and never changes.
 */

type Grid = boolean[][]

/**
 * For each version: repair bytes per block, then how many blocks there are.
 */
const REPAIR = [
  [10, 1],
  [16, 1],
  [26, 1],
  [18, 2],
  [24, 2],
  [16, 4],
  [18, 4],
  [22, 4],
  [22, 5],
  [26, 5],
  [30, 5],
  [22, 8],
  [22, 9],
  [24, 9],
  [24, 10],
  [28, 10],
  [28, 11],
  [26, 13],
  [26, 14],
  [26, 16],
] as const

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
for (let power = 0, value = 1; power < 255; power += 1) {
  EXP[power] = value
  EXP[power + 255] = value
  LOG[value] = power
  value = (value << 1) ^ (value & 128 ? 0x11d : 0)
}

function times(a: number, b: number): number {
  return a && b ? EXP[LOG[a] + LOG[b]] : 0
}

function range(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index)
}

/**
 * Places where the small squares sit, along one side.
 */
function anchors(version: number): number[] {
  if (version === 1) return []
  const last = version * 4 + 10
  const count = Math.floor(version / 7) + 2
  const step = Math.ceil((last - 6) / (count - 1) / 2) * 2
  return [
    6,
    ...range(count - 1)
      .map((index) => last - index * step)
      .toReversed(),
  ]
}

function wordCount(version: number): number {
  const size = version * 4 + 17
  const marks = anchors(version).length
  const small = marks ? marks * marks - 3 : 0
  const crossing = marks > 2 ? (marks - 2) * 2 * 5 : 0
  const versionInfo = version > 6 ? 36 : 0
  const fixed =
    3 * 64 + 31 + 2 * (size - 16) + small * 25 - crossing + versionInfo
  return Math.floor((size * size - fixed) / 8)
}

function repairOf(data: readonly number[], length: number): number[] {
  let factor = [1]
  for (const power of range(length)) {
    const next = [...factor, 0]
    factor.forEach((value, index) => {
      next[index + 1] ^= times(value, EXP[power])
    })
    factor = next
  }
  const rest = [...data, ...range(length).map(() => 0)]
  data.forEach((_, start) => {
    const lead = rest[start]
    factor.forEach((value, index) => {
      rest[start + index] ^= times(value, lead)
    })
  })
  return rest.slice(data.length)
}

function wordsOf(bytes: Uint8Array, version: number, room: number) {
  const wide = version > 9
  const bits = [
    '0100',
    bytes.length.toString(2).padStart(wide ? 16 : 8, '0'),
    ...Array.from(bytes, (byte) => byte.toString(2).padStart(8, '0')),
    '0000',
  ]
    .join('')
    .slice(0, room * 8)
  const words = (bits.match(/.{1,8}/g) ?? []).map((word) =>
    Number.parseInt(word.padEnd(8, '0'), 2),
  )
  const filler = range(room - words.length).map((index) =>
    index % 2 ? 0x11 : 0xec,
  )
  return [...words, ...filler]
}

/**
 * Blocks are woven into each other, so a stain never takes all of one.
 */
function weave(blocks: readonly (readonly number[])[]): number[] {
  const longest = Math.max(...blocks.map(({ length }) => length))
  return range(longest).flatMap((index) =>
    blocks.flatMap((block) => (index < block.length ? [block[index]] : [])),
  )
}

function encode(bytes: Uint8Array, version: number): number[] {
  const [repair, count] = REPAIR[version - 1]
  const total = wordCount(version)
  const room = total - repair * count
  const words = wordsOf(bytes, version, room)
  const short = Math.floor(room / count)
  const long = room % count
  let from = 0
  const blocks = range(count).map((index) => {
    const size = short + (index >= count - long ? 1 : 0)
    const block = words.slice(from, from + size)
    from += size
    return block
  })
  return [
    ...weave(blocks),
    ...weave(blocks.map((block) => repairOf(block, repair))),
  ]
}

class Drawing {
  readonly size: number
  readonly dark: Grid
  readonly #fixed: Grid

  constructor(private readonly version: number) {
    this.size = version * 4 + 17
    this.dark = range(this.size).map(() => Array(this.size).fill(false))
    this.#fixed = range(this.size).map(() => Array(this.size).fill(false))
    this.#drawFixed()
  }

  /**
   * Runs up and down in pairs from the right, past what is fixed.
   */
  fill(words: readonly number[], mask: (x: number, y: number) => boolean) {
    const bits = words.flatMap((word) =>
      range(8).map((bit) => ((word >> (7 - bit)) & 1) === 1),
    )
    let next = 0
    for (const [x, y] of this.#path()) {
      const bit = bits[next] ?? false
      this.dark[y][x] = bit !== mask(x, y)
      next += 1
    }
  }

  #path(): [number, number][] {
    const columns = range((this.size - 1) / 2).map((pair) => {
      const right = this.size - 1 - pair * 2
      return right > 6 ? right : right - 1
    })
    return columns
      .flatMap((right, index) =>
        range(this.size).flatMap((step): [number, number][] => {
          const y = index % 2 ? step : this.size - 1 - step
          return [
            [right, y],
            [right - 1, y],
          ]
        }),
      )
      .filter(([x, y]) => !this.#fixed[y][x])
  }

  #set(x: number, y: number, dark: boolean) {
    const inside = [x, y].every((at) => at >= 0 && at < this.size)
    if (!inside) return
    this.dark[y][x] = dark
    this.#fixed[y][x] = true
  }

  /**
   * Squares within squares, `reach` from the middle to the edge.
   */
  #square(cx: number, cy: number, reach: number, light: readonly number[]) {
    for (const dy of range(reach * 2 + 1)) {
      for (const dx of range(reach * 2 + 1)) {
        const ring = Math.max(Math.abs(dx - reach), Math.abs(dy - reach))
        this.#set(cx + dx - reach, cy + dy - reach, !light.includes(ring))
      }
    }
  }

  #drawFixed() {
    const end = this.size - 1
    for (const at of range(this.size)) {
      this.#set(6, at, at % 2 === 0)
      this.#set(at, 6, at % 2 === 0)
    }
    this.#square(3, 3, 4, [2, 4])
    this.#square(end - 3, 3, 4, [2, 4])
    this.#square(3, end - 3, 4, [2, 4])
    const places = anchors(this.version)
    const last = places.at(-1)
    for (const x of places) {
      for (const y of places) {
        const corner = [`6 6`, `6 ${last}`, `${last} 6`].includes(
          `${x} ${y}`,
        )
        if (!corner) this.#square(x, y, 2, [1])
      }
    }
    this.drawFormat(0)
    this.#drawVersion()
  }

  drawFormat(mask: number) {
    // The middle level of repair is written as nothing.
    const bits = ((mask << 10) | remainder(mask, 10, 0x537)) ^ 0x5412
    const end = this.size - 1
    const bit = (index: number) => ((bits >> index) & 1) === 1
    const across = [0, 1, 2, 3, 4, 5, 7, 8]
    across.forEach((at, index) => {
      this.#set(8, at, bit(index))
      this.#set(at, 8, bit(14 - index))
    })
    for (const index of range(8)) this.#set(end - index, 8, bit(index))
    for (const index of range(7)) {
      this.#set(8, end - 6 + index, bit(8 + index))
    }
    this.#set(8, end - 7, true)
  }

  #drawVersion() {
    if (this.version < 7) return
    const bits = (this.version << 12) | remainder(this.version, 12, 0x1f25)
    for (const index of range(18)) {
      const dark = ((bits >> index) & 1) === 1
      const far = this.size - 11 + (index % 3)
      const near = Math.floor(index / 3)
      this.#set(far, near, dark)
      this.#set(near, far, dark)
    }
  }
}

function remainder(value: number, length: number, by: number): number {
  return range(length).reduce(
    (rest) => (rest << 1) ^ ((rest >> (length - 1)) * by),
    value,
  )
}

/**
 * One mask suits the plain links drawn here, so they are not weighed
 * against each other. Any of them is allowed.
 */
const MASK = 2

export function qrOf(text: string): Grid {
  const bytes = new TextEncoder().encode(text)
  const version = REPAIR.findIndex(([repair, count], index) => {
    const room = wordCount(index + 1) - repair * count
    return bytes.length + (index > 8 ? 3 : 2) <= room
  })
  if (version === -1) throw new Error('Too long for a code to scan')
  const drawing = new Drawing(version + 1)
  drawing.drawFormat(MASK)
  drawing.fill(encode(bytes, version + 1), (x) => x % 3 === 0)
  return drawing.dark
}
