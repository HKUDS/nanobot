import type { Attachment } from 'svelte/attachments'
import { prefersReducedMotion } from 'svelte/motion'
import type { TransitionConfig } from 'svelte/transition'

/**
 * One pace for everything that comes, goes or makes room.
 */
const COME_MS = 240
const GO_MS = 140
const GLIDE_MS = 260
const BLUR_PX = 5
const SLIDE_PX = 8
const GLIDE = 'cubic-bezier(0.22, 1, 0.36, 1)'

function eased(t: number): number {
  return 1 - (1 - t) ** 3
}

/**
 * While one page gives way to another, only the pages themselves move.
 * Within a section the rest of the page goes on as usual.
 */
function isStill(): boolean {
  const { passing } = document.documentElement.dataset
  return (
    prefersReducedMotion.current ||
    (passing !== undefined && passing !== 'section')
  )
}

interface Spot {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Where things stood when their surroundings last came to rest.
 */
const spots = new WeakMap<Element, Spot>()
const pinned = new WeakMap<HTMLElement, string>()

function isFlowing(node: Element): node is HTMLElement {
  if (!(node instanceof HTMLElement)) return false
  return !['absolute', 'fixed'].includes(getComputedStyle(node).position)
}

function hold(node: HTMLElement, { x, y, width, height }: Spot) {
  Object.assign(node.style, {
    position: 'absolute',
    gridArea: 'auto',
    inset: `${y}px auto auto ${x}px`,
    width: `${width}px`,
    height: `${height}px`,
    margin: '0',
    pointerEvents: 'none',
  })
}

/**
 * Leaves something where it was last seen, but no longer in the way.
 */
function pin(node: HTMLElement, spot: Spot | undefined) {
  const { left, top, width, height } = node.getBoundingClientRect()
  pinned.set(node, node.style.cssText)
  hold(node, spot ?? { x: 0, y: 0, width, height })
  if (!spot) {
    const moved = node.getBoundingClientRect()
    const [x, y] = [left - moved.left, top - moved.top]
    hold(node, { x, y, width, height })
  }
  node.dataset.leaving = ''
}

function unpin(node: HTMLElement) {
  node.style.cssText = pinned.get(node) ?? ''
  pinned.delete(node)
  delete node.dataset.leaving
}

function place(node: Element, out: boolean, spot: Spot | undefined) {
  if (out) {
    if (isFlowing(node)) pin(node, spot)
  } else if (node instanceof HTMLElement && pinned.has(node)) {
    unpin(node)
  }
}

type Direction = 'in' | 'out'

/**
 * Those that come together do so one shortly after the other.
 */
const NEXT_MS = 22
const MOST_IN_TURN = 8
let inTurn = 0

function nextDelay(): number {
  if (inTurn === 0) setTimeout(() => (inTurn = 0))
  inTurn += 1
  return (Math.min(inTurn, MOST_IN_TURN) - 1) * NEXT_MS
}

/**
 * What takes the place of something waits for most of it to be gone.
 */
function wait({ parentElement }: Element): number {
  const leaving = parentElement?.querySelector(':scope > [data-leaving]')
  return leaving ? GO_MS * 0.6 : 0
}

function coming(node: Element): TransitionConfig {
  return {
    delay: wait(node) + nextDelay(),
    duration: COME_MS,
    easing: eased,
  }
}

function going(): TransitionConfig {
  return { duration: GO_MS, easing: eased }
}

function slide(by: number): TransitionConfig['css'] {
  return (t, u) =>
    `opacity: ${t}; filter: blur(${u * BLUR_PX}px); translate: 0 ${u * by}px`
}

interface Slide {
  /**
   * How far it slides. None for what covers other things.
   */
  by?: number
}

/**
 * Slides up into focus, and on up out of it. What goes makes room at once,
 * for `glide` to show.
 */
export function soft(
  node: Element,
  { by = SLIDE_PX }: Slide = {},
): (options?: { direction?: Direction }) => TransitionConfig {
  // Several may leave together, so this is asked before any of them does.
  const spot = spots.get(node)
  return ({ direction }: { direction?: Direction } = {}) => {
    if (isStill()) return { duration: 0 }
    const out = direction === 'out'
    place(node, out, spot)
    return { ...(out ? going() : coming(node)), css: slide(out ? -by : by) }
  }
}

function gapsAround({ parentElement }: HTMLElement) {
  if (!parentElement) return { row: 0, column: 0 }
  const { rowGap, columnGap } = getComputedStyle(parentElement)
  return {
    row: Number.parseFloat(rowGap) || 0,
    column: Number.parseFloat(columnGap) || 0,
  }
}

/**
 * The same for a strip in something that has a ground of its own, which
 * grows and shrinks with it.
 */
export function fold(node: HTMLElement): TransitionConfig {
  const height = node.offsetHeight
  const { row } = gapsAround(node)
  return {
    duration: isStill() ? 0 : GLIDE_MS,
    easing: eased,
    css: (t, u) =>
      `height: ${t * height}px; min-height: 0; margin-block-start: ${-u * row}px; overflow: hidden; opacity: ${t}; filter: blur(${u * BLUR_PX}px)`,
  }
}

/**
 * The same for something in a line, which its neighbours make room for.
 */
export function spread(node: HTMLElement): TransitionConfig {
  const { width } = node.getBoundingClientRect()
  const { column } = gapsAround(node)
  return {
    duration: isStill() ? 0 : GLIDE_MS,
    easing: eased,
    css: (t, u) =>
      `width: ${t * width}px; min-width: 0; flex: none; margin-inline-start: ${-u * column}px; overflow: hidden; white-space: nowrap; opacity: ${t}; filter: blur(${u * BLUR_PX}px)`,
  }
}

/**
 * Keeps what folds away in place until it has folded.
 */
export function linger(_node: Element): TransitionConfig {
  return { duration: isStill() ? 0 : GLIDE_MS }
}

/**
 * Further than this it does not travel, but comes up in its new place.
 */
const FAR = 360

function move(node: HTMLElement, from: Spot, to: Spot) {
  const [dx, dy] = [from.x - to.x, from.y - to.y]
  const distance = Math.hypot(dx, dy)
  if (distance < 1) return
  if (distance > FAR) {
    node.animate([{ opacity: 0, filter: `blur(${BLUR_PX}px)` }, {}], {
      duration: GLIDE_MS,
      easing: GLIDE,
    })
    return
  }
  // Added to a move still under way, so neither of them jumps.
  node.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0 0' }], {
    duration: GLIDE_MS,
    easing: GLIDE,
    composite: 'add',
  })
}

/**
 * Whatever is directly inside goes to its new place when something is
 * added, taken away or changed there, instead of being there at once. What
 * changes bit by bit, such as the size of the window, is left alone.
 */
export const glide: Attachment<HTMLElement> = (area) => {
  if (getComputedStyle(area).position === 'static') {
    area.style.position = 'relative'
  }
  const watched = new WeakSet<Element>([area])

  function isPlaced(child: Element): child is HTMLElement {
    return (
      isFlowing(child) && !pinned.has(child) && child.offsetParent === area
    )
  }

  /**
   * Gives back where each stood before.
   */
  function measure() {
    const before = new Map<HTMLElement, Spot | undefined>()
    for (const child of [...area.children].filter(isPlaced)) {
      const { width, height } = child.getBoundingClientRect()
      const { offsetLeft: x, offsetTop: y } = child
      before.set(child, spots.get(child))
      spots.set(child, { x, y, width, height })
    }
    return before
  }

  const sizes = new ResizeObserver(() => void measure())

  function watch(node: Element) {
    if (watched.has(node)) return
    watched.add(node)
    sizes.observe(node)
  }

  function settle() {
    const before = measure()
    for (const [child, from] of before) {
      watch(child)
      const to = spots.get(child)
      if (from && to && !isStill()) move(child, from, to)
    }
  }

  const changes = new MutationObserver(settle)
  changes.observe(area, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: ['data-leaving', 'data-wide'],
  })
  sizes.observe(area)
  settle()
  return () => {
    changes.disconnect()
    sizes.disconnect()
  }
}

/**
 * Takes the height of what is inside step by step. For the one element
 * within something that floats and has a ground of its own.
 */
export const grow: Attachment<HTMLElement> = (inner) => {
  const outer = inner.parentElement
  let last: number | undefined
  const sizes = new ResizeObserver(() => {
    const next = inner.offsetHeight
    const from = last
    last = next
    if (!outer || from === undefined || isStill()) return
    if (Math.abs(next - from) < 1) return
    const by = from - next
    outer.animate(
      [{ marginBlockEnd: `${by}px` }, { marginBlockEnd: '0px' }],
      { duration: GLIDE_MS, easing: GLIDE, composite: 'add' },
    )
  })
  sizes.observe(inner)
  return () => {
    sizes.disconnect()
  }
}
