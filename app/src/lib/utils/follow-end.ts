import type { Attachment } from 'svelte/attachments'
import { prefersReducedMotion } from 'svelte/motion'

/**
 * Nearer to the end than this counts as being there.
 */
const NEAR = 48
/**
 * Part of the way left that is covered in a sixtieth of a second.
 */
const EASE = 0.18
const FAR = 2400
/**
 * How long a wheel or a key goes on moving the page after it was used.
 */
const HAND_MS = 700
const HANDS = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const

function canGlide(way: number): boolean {
  return way <= FAR && !prefersReducedMotion.current
}

export interface EndFollower {
  attach: Attachment<HTMLElement>
  toEnd: (jump?: boolean) => void
  /**
   * Stops following, to look at something else.
   */
  letGo: () => void
  /**
   * Goes on following if that place turned out to be the end.
   */
  settle: () => void
}

/**
 * Keeps the end of something that grows in view, for as long as the reader
 * stays there. It glides after the text instead of jumping line by line,
 * and lets go at the first sign that the reader wants to look elsewhere.
 */
export function followEnd(onChange: (atEnd: boolean) => void): EndFollower {
  let view: HTMLElement | undefined
  let held = true
  let frame = 0
  let then = 0
  let top = 0
  let touched = -Infinity
  /**
   * On the way to another place, which may begin near the end.
   */
  let away = false

  function touch() {
    touched = performance.now()
  }

  function hold(next: boolean) {
    if (held === next) return
    held = next
    onChange(next)
  }

  function left(node: HTMLElement): number {
    return node.scrollHeight - node.clientHeight - node.scrollTop
  }

  function glide(now: number) {
    frame = 0
    if (!view || !held) return
    const way = left(view)
    const share = 1 - (1 - EASE) ** (Math.min(64, now - then) / 16.7)
    then = now
    if (way < 1) return
    const step = canGlide(way) ? way * share : way
    view.scrollTop += Math.max(1, step)
    top = view.scrollTop
    frame = requestAnimationFrame(glide)
  }

  function follow() {
    if (frame || !held) return
    then = performance.now()
    frame = requestAnimationFrame(glide)
  }

  function look(node: HTMLElement) {
    const byHand = performance.now() - touched < HAND_MS
    // The page also moves up by itself, when something above it folds.
    if (node.scrollTop < top - 1 && byHand) hold(left(node) < 1)
    else if (left(node) < NEAR) hold(true)
    else follow()
    top = node.scrollTop
  }

  function handleScroll() {
    if (view && !away) look(view)
  }

  /**
   * Of a long way, only the last is seen.
   */
  function skip(node: HTMLElement, all: boolean) {
    const end = node.scrollHeight
    if (all) node.scrollTop = end
    else if (left(node) > FAR) node.scrollTop = end - 2 * node.clientHeight
  }

  return {
    attach: (node) => {
      view = node
      // It glides by itself, and must not be smoothed twice.
      node.style.scrollBehavior = 'auto'
      node.scrollTop = node.scrollHeight
      top = node.scrollTop
      const resize = new ResizeObserver(follow)
      resize.observe(node)
      for (const child of node.children) resize.observe(child)
      node.addEventListener('scroll', handleScroll, { passive: true })
      for (const hand of HANDS) {
        node.addEventListener(hand, touch, { passive: true })
      }
      return () => {
        cancelAnimationFrame(frame)
        resize.disconnect()
        node.removeEventListener('scroll', handleScroll)
        for (const hand of HANDS) node.removeEventListener(hand, touch)
        view = undefined
      }
    },
    settle: () => {
      away = false
      if (view) top = view.scrollTop
      if (view && left(view) < NEAR) hold(true)
    },
    letGo: () => {
      away = true
      hold(false)
    },
    toEnd: (jump = false) => {
      away = false
      hold(true)
      if (view) skip(view, jump)
      follow()
    },
  }
}
