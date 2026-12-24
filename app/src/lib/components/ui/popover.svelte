<script lang="ts">
  import { Popover } from 'bits-ui'
  import type { Snippet } from 'svelte'

  import type {
    OverlayAlign,
    OverlaySide,
    TriggerSnippet,
  } from '#lib/types/ui.js'

  interface Props {
    open?: boolean
    side?: OverlaySide
    align?: OverlayAlign
    onOpenChange?: (open: boolean) => void
    trigger: TriggerSnippet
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
      {@render trigger(props)}
    {/snippet}
  </Popover.Trigger>

  <Popover.Portal>
    <Popover.Content {side} {align} sideOffset={6} collisionPadding={12}>
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps}>
          <div {...props} class="popover ui-float {className}">
            {@render children?.()}
          </div>
        </div>
      {/snippet}
    </Popover.Content>
  </Popover.Portal>
</Popover.Root>

<style>
  @layer components {
    .popover {
      width: max-content;
      min-width: 12rem;
      max-width: min(22rem, var(--bits-floating-available-width));
      padding: var(--space-4);
      font-size: var(--text-sm);
    }
  }
</style>
