<script lang="ts">
  import Quote from '@lucide/svelte/icons/quote'

  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Quote as Quoted } from '#lib/types/draft.js'
  import { soft } from '#lib/utils/motion.js'
  import { quotable, quoteFrom } from '#lib/utils/quotes.js'

  interface Props {
    /**
     * Only words in here can be quoted.
     */
    within?: HTMLElement
    onQuote: (quote: Quoted) => void
  }

  let { within, onQuote }: Props = $props()

  let place = $state.raw<{ range: Range; x: number; y: number }>()

  function chosen() {
    const selection = getSelection()
    if (!within || !selection || selection.isCollapsed) return undefined
    const range = quotable(selection.getRangeAt(0), within)
    if (!range) return undefined
    const { left, width, top } = range.getBoundingClientRect()
    return { range, x: left + width / 2, y: top }
  }

  /**
   * Waits for the pointer to let go, so it does not chase the selection.
   */
  function look() {
    setTimeout(() => (place = chosen()))
  }

  /**
   * Only what is selected has line breaks where they are seen.
   */
  function textOf(range: Range): string {
    const selection = getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    return selection?.toString().trim() ?? ''
  }

  function quote() {
    if (place) onQuote(quoteFrom(place.range, textOf(place.range)))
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
      background: var(--glass-float);
      backdrop-filter: var(--frost);
      box-shadow: var(--lift-2);
      transform: translate(-50%, calc(-100% - 0.375rem));
    }
  }
</style>
