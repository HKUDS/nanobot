<script lang="ts">
  import { Tooltip } from 'bits-ui'

  import type { OverlaySide, TriggerSnippet } from '#lib/types/ui.js'

  interface Props {
    text: string
    shortcut?: string
    side?: OverlaySide
    children: TriggerSnippet
  }

  let { text, shortcut, side = 'top', children }: Props = $props()
</script>

<Tooltip.Root>
  <Tooltip.Trigger>
    {#snippet child({ props })}
      {@render children(props)}
    {/snippet}
  </Tooltip.Trigger>

  <Tooltip.Portal>
    <Tooltip.Content {side} sideOffset={6} collisionPadding={8}>
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps}>
          <div {...props} class="tooltip ui-float">
            {text}
            {#if shortcut}
              <kbd>{shortcut}</kbd>
            {/if}
          </div>
        </div>
      {/snippet}
    </Tooltip.Content>
  </Tooltip.Portal>
</Tooltip.Root>

<style>
  @layer components {
    .tooltip {
      z-index: var(--z-tooltip);
      display: flex;
      gap: var(--space-2);
      max-width: 18rem;
      padding: 0.25rem 0.5rem;
      border-radius: var(--radius-sm);
      font-size: var(--text-xs);
      background: var(--inverse);
      box-shadow: none;
      color: var(--ink-inverse);
      line-height: var(--line-xs);
      pointer-events: none;
    }

    kbd {
      font-family: var(--font-sans);
      opacity: 0.65;
    }
  }
</style>
