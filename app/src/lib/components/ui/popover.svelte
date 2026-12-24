<script lang="ts">
  import { Popover } from 'bits-ui'
  import type { Snippet } from 'svelte'

  import type { OverlayAlign, OverlaySide } from '#lib/types/ui.js'

  interface Props {
    open?: boolean
    side?: OverlaySide
    align?: OverlayAlign
    onOpenChange?: (open: boolean) => void
    trigger: Snippet
    children?: Snippet
    class?: string
  }

  let {
    open = $bindable(false),
    side = 'bottom',
    align = 'center',
    onOpenChange,
    trigger,
    children,
    class: className = '',
  }: Props = $props()
</script>

<Popover.Root bind:open {onOpenChange}>
  <Popover.Trigger>
    {#snippet child({ props })}
      <span {...props} class="trigger">
        {@render trigger()}
      </span>
    {/snippet}
  </Popover.Trigger>

  <Popover.Portal>
    <Popover.Content {side} {align} sideOffset={6}>
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps} class="popper">
          <div {...props} class="content {className}">
            {@render children?.()}
          </div>
        </div>
      {/snippet}
    </Popover.Content>
  </Popover.Portal>
</Popover.Root>

<style>
  @layer components {
    .trigger {
      display: inline-flex;
    }

    .popper {
      z-index: var(--z-popover);
    }

    .content {
      min-width: 14rem;
      max-width: calc(100vw - var(--space-8));
      padding: var(--space-3);
      border-radius: var(--radius-lg);
      border: 1px solid var(--border-default);
      background: var(--surface-overlay);
      color: var(--ink-primary);
      box-shadow: var(--shadow-md);
      outline: none;
    }
  }
</style>
