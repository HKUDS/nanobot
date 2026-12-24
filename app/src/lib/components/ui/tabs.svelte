<script lang="ts">
  import { Tabs } from 'bits-ui'

  import type { DisclosureItem } from '#lib/types/ui.js'

  import Glider from './glider.svelte'

  interface Props {
    value?: string
    items: readonly DisclosureItem[]
    orientation?: 'horizontal' | 'vertical'
    onValueChange?: (value: string) => void
    class?: string
  }

  let {
    value = $bindable(''),
    items,
    orientation = 'horizontal',
    onValueChange,
    class: className = '',
  }: Props = $props()
</script>

<Tabs.Root bind:value {orientation} {onValueChange}>
  {#snippet child({ props })}
    <div {...props} class="tabs {className}">
      <Tabs.List>
        {#snippet child({ props: listProps })}
          <div {...listProps} class="list">
            <Glider target="[data-state='active']" />
            {#each items as item (item.value)}
              <Tabs.Trigger value={item.value} disabled={item.disabled}>
                {#snippet child({ props: triggerProps })}
                  <button {...triggerProps} class="trigger">
                    {item.label}
                  </button>
                {/snippet}
              </Tabs.Trigger>
            {/each}
          </div>
        {/snippet}
      </Tabs.List>

      {#each items as item (item.value)}
        <Tabs.Content value={item.value}>
          {#snippet child({ props: contentProps })}
            <div {...contentProps} class="content">
              {@render item.content()}
            </div>
          {/snippet}
        </Tabs.Content>
      {/each}
    </div>
  {/snippet}
</Tabs.Root>

<style>
  @layer components {
    .tabs {
      display: flex;
      flex-direction: column;
      gap: var(--space-3);

      &[data-orientation='vertical'] {
        flex-direction: row;
        gap: var(--space-5);
      }
    }

    .list {
      --glider-fill: var(--well-hover);
      --glider-time: var(--time-move);
      position: relative;
      display: flex;
      gap: 2px;
      width: fit-content;

      &[data-orientation='vertical'] {
        flex-direction: column;
        flex-shrink: 0;
        min-width: 8rem;
      }
    }

    .trigger {
      position: relative;
      display: inline-flex;
      align-items: center;
      height: var(--row);
      padding-inline: 0.625rem;
      border-radius: var(--radius-md);
      color: var(--ink-2);
      font-size: var(--text-sm);
      font-weight: 500;
      line-height: var(--line-sm);
      white-space: nowrap;
      cursor: default;
      transition: color var(--time-tint) linear;

      &:hover,
      &[data-state='active'] {
        color: var(--ink);
      }

      &:disabled {
        opacity: 0.4;
        pointer-events: none;
      }
    }

    .content {
      flex: 1;
      min-width: 0;

      &[data-state='active'] {
        animation: settle var(--time-move) var(--glide);
      }
    }

    @keyframes settle {
      from {
        opacity: 0;
        translate: 0 0.25rem;
      }
    }
  }
</style>
