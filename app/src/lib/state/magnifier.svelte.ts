import type { Attachment } from 'svelte/attachments'

interface Point {
  x: number
  y: number
}

const MOST = 12
const CLOSER = 1.4
const CLOSE = 2.5
/**
 * How fast a pinch on a trackpad goes, which arrives as a wheel.
 */
const WHEEL = 0.01
/**
 * A finger that went this far to the side wants the next one.
 */
const SWIPE_PX = 60

function apart([a, b]: Point[]): number {
  return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0
}

function middle(points: Point[]): Point {
  const sum = points.reduce((all, { x, y }) => ({
    x: all.x + x,
    y: all.y + y,
  }))
  return { x: sum.x / points.length, y: sum.y / points.length }
}

function clamp(value: number, most: number): number {
  return Math.min(most, Math.max(-most, value))
}

/**
 * Brings something closer and moves it about, by wheel, finger or pointer.
 * Places are counted from the middle.
 */
export class Magnifier {
  scale = $state(1)
  x = $state(0)
  y = $state(0)
  held = $state(false)

  #width = 0
  #height = 0
  #points = new Map<number, Point>()
  #swiped = 0

  constructor(private readonly onSwipe: (by: number) => void) {}

  readonly close = $derived(this.scale > 1)

  reset() {
    this.scale = 1
    this.move(0, 0)
  }

  closer() {
    this.zoom(CLOSER)
  }

  farther() {
    this.zoom(1 / CLOSER)
  }

  toggle(at: Point) {
    if (this.close) this.reset()
    else this.zoom(CLOSE, at)
  }

  /**
   * What is at the given place stays there.
   */
  zoom(by: number, at: Point = { x: 0, y: 0 }) {
    const next = Math.min(MOST, Math.max(1, this.scale * by))
    const ratio = next / this.scale
    this.scale = next
    this.#place(
      at.x - (at.x - this.x) * ratio,
      at.y - (at.y - this.y) * ratio,
    )
  }

  move(dx: number, dy: number) {
    this.#place(this.x + dx, this.y + dy)
  }

  /**
   * Never so far that it is lost beside the window.
   */
  #place(x: number, y: number) {
    this.x = clamp(x, ((this.scale - 1) * this.#width) / 2)
    this.y = clamp(y, ((this.scale - 1) * this.#height) / 2)
  }

  #drag(id: number, to: Point) {
    const from = this.#points.get(id)
    if (!from) return
    const before = [...this.#points.values()]
    this.#points.set(id, to)
    const after = [...this.#points.values()]
    if (after.length > 1) {
      this.zoom(apart(after) / Math.max(1, apart(before)), middle(after))
    } else if (this.close) {
      this.move(to.x - from.x, to.y - from.y)
    } else {
      this.#swiped += to.x - from.x
    }
  }

  #release(id: number) {
    this.#points.delete(id)
    this.held = this.#points.size > 0
    if (this.held) return
    if (Math.abs(this.#swiped) > SWIPE_PX) {
      this.onSwipe(-Math.sign(this.#swiped))
    }
    this.#swiped = 0
  }

  readonly watch: Attachment<HTMLElement> = (node) => {
    const from = ({ clientX, clientY }: MouseEvent): Point => {
      const { left, top, width, height } = node.getBoundingClientRect()
      return {
        x: clientX - left - width / 2,
        y: clientY - top - height / 2,
      }
    }
    const listeners = new AbortController()
    const { signal } = listeners
    const size = new ResizeObserver(() => {
      this.#width = node.clientWidth
      this.#height = node.clientHeight
    })
    size.observe(node)
    node.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault()
        const { ctrlKey, metaKey, deltaX, deltaY } = event
        if (ctrlKey || metaKey) {
          this.zoom(Math.exp(-deltaY * WHEEL), from(event))
        } else {
          this.move(-deltaX, -deltaY)
        }
      },
      { passive: false, signal },
    )
    node.addEventListener(
      'pointerdown',
      (event) => {
        if (event.button !== 0) return
        node.setPointerCapture(event.pointerId)
        this.#points.set(event.pointerId, from(event))
        this.held = true
      },
      { signal },
    )
    node.addEventListener(
      'pointermove',
      (event) => {
        this.#drag(event.pointerId, from(event))
      },
      { signal },
    )
    for (const name of ['pointerup', 'pointercancel'] as const) {
      node.addEventListener(
        name,
        ({ pointerId }) => {
          this.#release(pointerId)
        },
        { signal },
      )
    }
    node.addEventListener(
      'dblclick',
      (event) => {
        this.toggle(from(event))
      },
      {
        signal,
      },
    )
    return () => {
      listeners.abort()
      size.disconnect()
      this.#points.clear()
    }
  }
}
