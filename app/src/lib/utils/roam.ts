import type { Attachment } from 'svelte/attachments'

interface Way {
  /**
   * How far along the way something is, and how far off it.
   */
  along: (dx: number, dy: number) => number
  off: (dx: number, dy: number) => number
}

const WAYS: Record<string, Way> = {
  ArrowDown: { along: (_, dy) => dy, off: (dx) => dx },
  ArrowUp: { along: (_, dy) => -dy, off: (dx) => dx },
  ArrowRight: { along: (dx) => dx, off: (_, dy) => dy },
  ArrowLeft: { along: (dx) => -dx, off: (_, dy) => dy },
}

/**
 * What lies aside is reached only when nothing lies ahead.
 */
const ASIDE = 6
const NEAR = 4

function placeOf(node: Element) {
  const { left, top, height } = node.getBoundingClientRect()
  return { x: left, y: top + height / 2 }
}

function nearest(
  from: Element,
  all: readonly HTMLElement[],
  { along, off }: Way,
): HTMLElement | undefined {
  const start = placeOf(from)
  const [best] = all
    .map((node) => {
      const { x, y } = placeOf(node)
      const ahead = along(x - start.x, y - start.y)
      const aside = Math.abs(off(x - start.x, y - start.y))
      return { node, ahead, cost: ahead + aside * ASIDE }
    })
    .filter(({ ahead }) => ahead > NEAR)
    .toSorted((a, b) => a.cost - b.cost)
  return best?.node
}

function isField(target: Element): target is HTMLInputElement {
  return target instanceof HTMLInputElement && target.type !== 'checkbox'
}

/**
 * Arrow keys go to whatever is next in that direction, in as many columns
 * as there are. From a field, down leads to the first one.
 */
export function roam(selector: string): Attachment<HTMLElement> {
  return (area) => {
    function next(target: Element, way: Way, key: string) {
      const all = [...area.querySelectorAll<HTMLElement>(selector)]
      if (!isField(target)) return nearest(target, all, way)
      return key === 'ArrowDown' ? all[0] : undefined
    }

    function handle(event: KeyboardEvent) {
      const way = WAYS[event.key]
      const { target } = event
      if (!way || event.altKey || !(target instanceof Element)) return
      const found = next(target, way, event.key)
      if (!found) return
      event.preventDefault()
      found.focus()
      found.scrollIntoView({ block: 'nearest' })
    }

    area.addEventListener('keydown', handle)
    return () => {
      area.removeEventListener('keydown', handle)
    }
  }
}
