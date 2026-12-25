<script lang="ts">
  import MoreHorizontal from '@lucide/svelte/icons/ellipsis'
  import type { Snippet } from 'svelte'
  import type { Attachment } from 'svelte/attachments'

  import Button from '#lib/components/ui/button.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { soft } from '#lib/utils/motion.js'

  interface Props {
    /**
     * What hangs in the margin: a place in an order, or a face.
     */
    mark?: Snippet
    title: string
    detail?: string
    /**
     * How it stands.
     */
    tail?: Snippet
    items?: readonly MenuEntry[]
    quiet?: boolean
    onOpen?: () => void
    attach?: Attachment<HTMLElement>
  }

  let {
    mark,
    title,
    detail,
    tail,
    items = [],
    quiet = false,
    onOpen,
    attach = () => undefined,
  }: Props = $props()
</script>

<!-- One of several things that can be opened and acted on. -->
<div
  class="entry"
  transition:soft
  data-quiet={quiet || undefined}
  {@attach attach}
>
  <span class="mark">{@render mark?.()}</span>
  <button type="button" class="open" disabled={!onOpen} onclick={onOpen}>
    <span class="title">{title}</span>
    {#if detail}<span class="detail">{detail}</span>{/if}
  </button>
  <div class="tail">{@render tail?.()}</div>
  {#if items.length > 0}
    <DropdownMenu {items} align="end">
      {#snippet trigger(props)}
        <Button
          {...props}
          variant="ghost"
          size="sm"
          icon
          aria-label={m.ui_toggle_options()}
        >
          <MoreHorizontal size={16} aria-hidden="true" />
        </Button>
      {/snippet}
    </DropdownMenu>
  {/if}
</div>

<style>
  @layer components {
    .entry {
      position: relative;
      display: grid;
      grid-template-columns: 1.75rem minmax(0, 1fr) auto auto;
      gap: 0.5rem;
      align-items: center;
      min-height: 3rem;
      margin-inline: -0.5rem;
      padding-inline: 0.5rem;
      border-radius: var(--radius-md);
      transition: background-color var(--time-tint) linear;

      &:hover:has(.open:enabled) {
        background: var(--hover);
      }

      &:global([data-over]) {
        box-shadow: inset 0 2px var(--ink);
      }

      &[data-quiet] .title {
        color: var(--ink-2);
      }
    }

    .mark {
      display: grid;
      place-items: center start;
      font-family: var(--font-mono);
      font-size: var(--text-fact);
      color: var(--ink-3);
    }

    .open {
      display: grid;
      padding-block: 0.375rem;
      text-align: start;

      /* All of the row opens it. */
      &:enabled::before {
        position: absolute;
        inset: 0;
        content: '';
      }
    }

    .title,
    .detail {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .title {
      font-size: var(--text-md);
      font-weight: 500;
      line-height: var(--line-sm);
      color: var(--ink);
    }

    .detail {
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      color: var(--ink-3);
    }

    .tail {
      position: relative;
      display: flex;
      gap: 0.5rem;
      align-items: center;
      font-size: var(--text-sm);
      color: var(--ink-3);

      &:not(:has(button, a, input)) {
        pointer-events: none;
      }
    }

    .entry > :global(button:last-child:not(.open)) {
      position: relative;
    }
  }
</style>
