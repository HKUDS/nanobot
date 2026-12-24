import type { Attachment } from 'svelte/attachments'

const TYPE = 'application/x-nanobot-order'

/**
 * Lets a row be dragged, and another be dropped in its place.
 */
export function reorder(
  id: string,
  onDrop: (id: string) => void,
): Attachment<HTMLElement> {
  return (node) => {
    const gone = new AbortController()
    const { signal } = gone
    node.draggable = true

    const isOurs = (event: DragEvent) =>
      event.dataTransfer?.types.includes(TYPE) === true

    node.addEventListener(
      'dragstart',
      (event) => event.dataTransfer?.setData(TYPE, id),
      { signal },
    )
    node.addEventListener(
      'dragover',
      (event) => {
        if (!isOurs(event)) return
        event.preventDefault()
        node.dataset.over = ''
      },
      { signal },
    )
    for (const type of ['dragleave', 'drop'] as const) {
      node.addEventListener(type, () => delete node.dataset.over, {
        signal,
      })
    }
    node.addEventListener(
      'drop',
      (event) => {
        if (!isOurs(event)) return
        event.preventDefault()
        const dropped = event.dataTransfer?.getData(TYPE)
        if (dropped && dropped !== id) onDrop(dropped)
      },
      { signal },
    )
    return () => {
      gone.abort()
    }
  }
}
