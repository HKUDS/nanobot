import type { OnNavigate } from '$app/navigation'
import { prefersReducedMotion } from 'svelte/motion'

/**
 * How much gives way: everything but what every page has, only what was
 * said in a topic, or what a section shows next to its own list of places.
 */
type Extent = 'page' | 'topic' | 'section'

const EXTENTS: Record<string, Extent> = {
  t: 'topic',
  settings: 'section',
  tools: 'section',
}

function sectionOf({ pathname }: URL): string {
  return pathname.split('/')[1] ?? ''
}

/**
 * Undefined while the page stays the same, which then changes by itself.
 */
function extentOf(from: URL, to: URL): Extent | undefined {
  if (from.pathname === to.pathname) return undefined
  const section = sectionOf(to)
  return (section === sectionOf(from) && EXTENTS[section]) || 'page'
}

function isAble(): boolean {
  return 'startViewTransition' in document && !prefersReducedMotion.current
}

let current: ViewTransition | undefined

function pass(
  extent: Extent,
  from: URL,
  navigation: OnNavigate,
): Promise<void> {
  const { dataset } = document.documentElement
  delete dataset.arriving
  dataset.passing = extent
  dataset.from = sectionOf(from) || 'home'
  return new Promise((resolve) => {
    const transition = document.startViewTransition(async () => {
      resolve()
      // One that is called off has nothing to wait for.
      await navigation.complete.catch(() => undefined)
      dataset.arriving = extent
    })
    current = transition
    // Skipped when another one starts, or in a window that is not seen.
    transition.ready.catch(() => undefined)
    void transition.finished.finally(() => {
      if (current !== transition) return
      delete dataset.passing
      delete dataset.arriving
      delete dataset.from
    })
  })
}

/**
 * Only what differs between two pages moves. Which parts there are, and how
 * each of them goes and comes, is in the styles. Given to `onNavigate`,
 * which waits for what is returned.
 */
export function passage(navigation: OnNavigate): Promise<void> | undefined {
  const { from, to } = navigation
  if (!from || !to || !isAble()) return undefined
  const extent = extentOf(from.url, to.url)
  return extent && pass(extent, from.url, navigation)
}
