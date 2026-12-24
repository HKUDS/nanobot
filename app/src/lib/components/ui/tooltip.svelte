<script lang="ts">
  import { Tooltip } from 'bits-ui'
  import type { Snippet } from 'svelte'

  import type { OverlaySide } from '#lib/types/ui.js'

  interface Props {
    text: string
    side?: OverlaySide
    children: Snippet
  }

  let { text, side = 'top', children }: Props = $props()
</script>

<Tooltip.Root>
  <Tooltip.Trigger>
    {#snippet child({ props })}
      <span {...props} class="trigger">
        {@render children()}
      </span>
    {/snippet}
  </Tooltip.Trigger>

  <Tooltip.Portal>
    <Tooltip.Content {side} sideOffset={6}>
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps} class="popper">
          <div {...props} class="content">
            {text}
          </div>
        </div>
      {/snippet}
    </Tooltip.Content>
  </Tooltip.Portal>
</Tooltip.Root>

<style>
  @layer components {
    .trigger {
      display: inline-flex;
    }

    .popper {
      z-index: var(--z-tooltip);
    }

    .content {
      max-width: 18rem;
      padding: var(--space-1) var(--space-2);
      border-radius: var(--radius-sm);
      background: var(--accent-solid);
      color: var(--accent-ink);
      font-size: var(--text-xs);
      line-height: var(--leading-tight);
      box-shadow: var(--shadow-sm);
      pointer-events: none;
    }
  }
</style>
