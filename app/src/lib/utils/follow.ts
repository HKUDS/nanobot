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

    function place() {
      const target = container.querySelector<HTMLElement>(selector)
      watch(target)
      if (target) {
        if (visible) moveTo(target)
        else appearAt(target)
      }
      visible = target !== null
      marker.style.opacity = visible ? '1' : '0'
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
      mutations.disconnect()
      resize.disconnect()
    }
  }
}
