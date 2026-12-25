import type { Attachment } from 'svelte/attachments'

const TYPE = 'application/x-nanobot-order'

/**
 * Between which two rows something would land, and where that is.
 */
interface Gap {
  index: number
  top: number
}

/**
 * Halfway between two rows, or at the edge of the only one.
 */
function middle(rows: readonly DOMRect[], index: number): number {
  const edges = [
    ...rows
      .slice(0, index)
      .map(({ bottom }) => bottom)
      .slice(-1),
    ...rows.slice(index, index + 1).map(({ top }) => top),
  ]
  const sum = edges.reduce((all, edge) => all + edge, 0)
  return sum / Math.max(1, edges.length)
}

/**
 * A list whose rows can be dragged to another place. The whole list takes
 * what is dropped, so there is no spot in it where nothing would happen.
 */
export class Ordering {
  dragged = $state<string>()
  gap = $state.raw<Gap>()

  constructor(
    private readonly ids: () => readonly string[],
    private readonly onMove: (id: string, to: number) => void,
  ) {}

  /**
   * For what a row is held by.
   */
  handle(id: string): Attachment<HTMLElement> {
    return (node) => {
      const gone = new AbortController()
      const { signal } = gone
      node.draggable = true
      node.addEventListener(
        'dragstart',
        ({ dataTransfer }) => {
          dataTransfer?.setData(TYPE, id)
          // The picture of it is taken first.
          setTimeout(() => (this.dragged = id))
        },
        { signal },
      )
      node.addEventListener(
        'dragend',
        () => {
          this.#end()
        },
        { signal },
      )
      return () => {
        gone.abort()
      }
    }
  }

  /**
   * For the list. Each of its rows is marked with `data-order`.
   */
  readonly list: Attachment<HTMLElement> = (node) => {
    const gone = new AbortController()
    const { signal } = gone
    node.addEventListener(
      'dragover',
      (event) => {
        if (!event.dataTransfer?.types.includes(TYPE)) return
        event.preventDefault()
        this.gap = this.#gapAt(node, event.clientY)
      },
      { signal },
    )
    node.addEventListener(
      'dragleave',
      ({ relatedTarget }) => {
        if (!node.contains(relatedTarget as Node | null)) {
          this.gap = undefined
        }
      },
      { signal },
    )
    node.addEventListener(
      'drop',
      (event) => {
        event.preventDefault()
        this.#drop()
      },
      { signal },
    )
    return () => {
      gone.abort()
    }
  }

  #gapAt(list: HTMLElement, y: number): Gap | undefined {
    const from = list.getBoundingClientRect().top
    const rows = [...list.querySelectorAll(':scope > [data-order]')].map(
      (row) => row.getBoundingClientRect(),
    )
    const index = rows.filter(
      ({ top, height }) => y > top + height / 2,
    ).length
    if (this.#stays(index)) return undefined
    return { index, top: middle(rows, index) - from }
  }

  /**
   * Right before or after itself it is where it was.
   */
  #stays(index: number): boolean {
    const own = this.ids().indexOf(this.dragged ?? '')
    return index === own || index === own + 1
  }

  #drop() {
    const { dragged, gap } = this
    this.#end()
    if (!dragged || !gap) return
    const own = this.ids().indexOf(dragged)
    this.onMove(dragged, gap.index > own ? gap.index - 1 : gap.index)
  }

  #end() {
    this.dragged = undefined
    this.gap = undefined
  }
}
