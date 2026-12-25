import type { Attachment } from 'svelte/attachments'

const WATCHED = [
  'aria-current',
  'aria-pressed',
  'aria-selected',
  'data-state',
  'data-highlighted',
  'data-selected',
  'data-disabled',
]

/**
 * Where an element is within another, whatever lies between them. Offsets
 * leave out transforms, so this also holds while either is moving.
 */
function placeIn(container: HTMLElement, target: HTMLElement) {
  let [x, y] = [0, 0]
  let node: Element | null = target
  while (node instanceof HTMLElement && node !== container) {
    x += node.offsetLeft
    y += node.offsetTop
    node = node.offsetParent
  }
  return [x, y]
}

/**
 * Between two items there is nothing to be on for a moment: a gap, a line,
 * or only the time from leaving one to entering the next. So it stays for a
 * little, and only what is not taken up again fades.
 */
const STAY_MS = 160
/**
 * As long as it takes to fade, after which it is no longer anywhere.
 */
const FADE_MS = 100

/**
 * Keeps an absolutely positioned element on top of the sibling that matches
 * `selector`, so a selection travels between items instead of blinking from
 * one to the next. The parent must be positioned.
 */
export function follow(selector: string): Attachment<HTMLElement> {
  return (marker) => {
    const { parentElement } = marker
    if (!parentElement) return
    const container = parentElement

    let visible = false
    let leaving: ReturnType<typeof setTimeout> | undefined
    let watched: HTMLElement | null = null
    const resize = new ResizeObserver(() => {
      place()
    })

    function watch(target: HTMLElement | null) {
      if (target === watched) return
      if (watched) resize.unobserve(watched)
      if (target) resize.observe(target)
      watched = target
    }

    function moveTo(target: HTMLElement) {
      const [x, y] = placeIn(container, target)
      marker.style.translate = `${x}px ${y}px`
      marker.style.width = `${target.offsetWidth}px`
      marker.style.height = `${target.offsetHeight}px`
    }

    // Appear in place; only travel when already on screen.
    function appearAt(target: HTMLElement) {
      marker.style.transitionProperty = 'opacity'
      moveTo(target)
      marker.getBoundingClientRect()
      marker.style.transitionProperty = ''
    }

    function stand(target: HTMLElement) {
      clearTimeout(leaving)
      leaving = undefined
      if (visible) moveTo(target)
      else appearAt(target)
      visible = true
      marker.style.opacity = '1'
    }

    function leave() {
      if (!visible || leaving) return
      leaving = setTimeout(() => {
        marker.style.opacity = '0'
        leaving = setTimeout(() => (visible = false), FADE_MS)
      }, STAY_MS)
    }

    function place() {
      const target = container.querySelector<HTMLElement>(selector)
      watch(target)
      if (target) stand(target)
      else leave()
    }

    const mutations = new MutationObserver(place)
    mutations.observe(container, {
      attributeFilter: WATCHED,
      childList: true,
      subtree: true,
    })
    resize.observe(container)
    place()

    return () => {
      clearTimeout(leaving)
      mutations.disconnect()
      resize.disconnect()
    }
  }
}
