import type { Attachment } from 'svelte/attachments'

interface Point {
  x: number
  y: number
}

/**
 * Follows the pointer from the moment it is pressed until it lets go.
 */
export function drag(
  onMove: (point: Point) => void,
): Attachment<HTMLElement> {
  return (node) => {
    function press(event: PointerEvent) {
      event.preventDefault()
      node.setPointerCapture(event.pointerId)
    }

    function move(event: PointerEvent) {
      if (!node.hasPointerCapture(event.pointerId)) return
      onMove({ x: event.clientX, y: event.clientY })
    }

    node.addEventListener('pointerdown', press)
    node.addEventListener('pointermove', move)
    return () => {
      node.removeEventListener('pointerdown', press)
      node.removeEventListener('pointermove', move)
    }
  }
}
