<script lang="ts">
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Quote } from '#lib/types/draft.js'
  import { boxesOf, mark, unmark } from '#lib/utils/ink.js'
  import { soft } from '#lib/utils/motion.js'
  import { findWords } from '#lib/utils/quotes.js'

  interface Props {
    /**
     * What the words stand on.
     */
    sheet: HTMLElement
  }

  let { sheet }: Props = $props()

  interface Spot {
    x: number
    y: number
  }

  const room = getRoom()
  const quotes = $derived(room().quiet ? [] : room().draft.quotes)

  let spots = $state.raw<ReadonlyMap<Quote, Spot>>(new Map())
  const ranges = new Map<Quote, Range>()

  function isThere({ collapsed, startContainer }: Range): boolean {
    return !collapsed && sheet.contains(startContainer)
  }

  function look({ text, turnId, at }: Quote): Range | undefined {
    const turn =
      turnId && sheet.querySelector(`[data-turn='${CSS.escape(turnId)}']`)
    return turn ? findWords(turn, text, at) : undefined
  }

  /**
   * Looked for once, and again only when the page was drawn anew.
   */
  function rangeOf(quote: Quote): Range | undefined {
    const known = ranges.get(quote)
    if (known && isThere(known)) return known
    if (known) unmark(known)
    const range = look(quote)
    if (range) {
      ranges.set(quote, range)
      mark(range)
    } else {
      ranges.delete(quote)
    }
    return range
  }

  function boxOf(quote: Quote): DOMRect | undefined {
    if (quote.stepId) {
      return sheet
        .querySelector(`[data-step='${CSS.escape(quote.stepId)}'] .verb`)
        ?.getBoundingClientRect()
    }
    const range = rangeOf(quote)
    return range && boxesOf(range).at(-1)
  }

  function measure(all: readonly Quote[]) {
    const { left, top } = sheet.getBoundingClientRect()
    const found = all.flatMap((quote) => {
      const box = boxOf(quote)
      return box
        ? [[quote, { x: box.right - left, y: box.top - top }] as const]
        : []
    })
    spots = new Map(found)
  }

  function forget(gone: Iterable<[Quote, Range]>) {
    for (const [quote, range] of gone) {
      unmark(range)
      ranges.delete(quote)
    }
  }

  $effect(() => {
    const all = quotes
    forget([...ranges].filter(([quote]) => !all.includes(quote)))
    // It tells the size once at the start, so this measures by itself.
    const sizes = new ResizeObserver(() => measure(all))
    sizes.observe(sheet)
    return () => sizes.disconnect()
  })

  $effect(() => () => forget([...ranges]))
</script>

<!-- The number each quote has in the console, where its words stand. -->
{#each quotes as quote, index (quote)}
  {const spot = $derived(spots.get(quote))}
  {#if spot}
    <span
      class="number"
      transition:soft={{ by: 0 }}
      style:left="{spot.x}px"
      style:top="{spot.y}px"
      aria-hidden="true"
    >
      {index + 1}
    </span>
  {/if}
{/each}

<style>
  @layer components {
    .number {
      position: absolute;
      z-index: 1;
      display: grid;
      place-items: center;
      min-width: 0.875rem;
      height: 0.875rem;
      margin: -0.4375rem 0 0 -0.25rem;
      padding-inline: 0.1875rem;
      border-radius: var(--radius-xs);
      background: var(--ember);
      font-size: 0.625rem;
      font-weight: 650;
      font-variant-numeric: tabular-nums;
      line-height: 1;
      color: var(--ink-inverse);
      pointer-events: none;
    }

    :global(::highlight(quoted)) {
      background-color: var(--ember-soft-hover);
    }
  }
</style>
