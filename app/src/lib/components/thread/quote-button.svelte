<script lang="ts">
  import Quote from '@lucide/svelte/icons/quote'

  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Quote as Quoted } from '#lib/types/draft.js'
  import { soft } from '#lib/utils/motion.js'
  import { quoteFrom } from '#lib/utils/quotes.js'

  interface Props {
    /**
     * Only words in here can be quoted.
     */
    within?: HTMLElement
    onQuote: (quote: Quoted) => void
  }

  let { within, onQuote }: Props = $props()

  let place = $state.raw<{
    range: Range
    text: string
    x: number
    y: number
  }>()

  function inside({ commonAncestorContainer: node }: Range): boolean {
    return within?.contains(node) === true
  }

  function chosen() {
    const selection = getSelection()
    if (!selection || selection.isCollapsed) return undefined
    const range = selection.getRangeAt(0)
    const text = selection.toString().trim()
    if (!text || !inside(range)) return undefined
    const { left, width, top } = range.getBoundingClientRect()
    return { range, text, x: left + width / 2, y: top }
  }

  /**
   * Waits for the pointer to let go, so it does not chase the selection.
   */
  function look() {
    setTimeout(() => (place = chosen()))
  }

  function quote() {
    if (place) onQuote(quoteFrom(place.range, place.text))
    getSelection()?.removeAllRanges()
    place = undefined
  }
</script>

<svelte:document
  onpointerup={look}
  onkeyup={look}
  onselectionchange={() => {
    if (getSelection()?.isCollapsed) place = undefined
  }}
/>
<svelte:window onscrollcapture={() => (place = undefined)} />

{#if place}
  <div
    class="quote"
    transition:soft
    style:left="{place.x}px"
    style:top="{place.y}px"
  >
    <Button
      size="sm"
      onpointerdown={(event: PointerEvent) => event.preventDefault()}
      onclick={quote}
    >
      <Quote size={14} aria-hidden="true" />
      {m.quote_add()}
    </Button>
  </div>
{/if}

<style>
  @layer components {
    .quote {
      position: fixed;
      z-index: var(--z-popover);
      width: max-content;
      border-radius: var(--radius-md);
      background: var(--float);
      box-shadow: var(--lift-2);
      transform: translate(-50%, calc(-100% - 0.375rem));
    }
  }
</style>
