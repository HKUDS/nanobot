<script lang="ts">
  import { Tabs } from 'bits-ui'

  import type { DisclosureItem } from '#lib/types/ui.js'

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
        align-items: flex-start;
      }
    }

    .list {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2px;
      border-radius: var(--radius-md);
      border: 1px solid var(--border-subtle);
      background: var(--surface-subtle);
      width: fit-content;

      &[data-orientation='vertical'] {
        flex-direction: column;
        align-items: stretch;
      }
    }

    .trigger {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: var(--control-sm);
      padding-inline: var(--space-3);
      border: none;
      border-radius: calc(var(--radius-md) - 2px);
      background: transparent;
      color: var(--ink-secondary);
      font-size: var(--text-sm);
      font-weight: 500;
      cursor: pointer;
      transition:
        background-color var(--duration-fast) var(--ease-out),
        color var(--duration-fast) var(--ease-out);

      &:hover:not(:disabled) {
        color: var(--ink-primary);
      }

      &[data-state='active'] {
        background: var(--surface-elevated);
        color: var(--ink-primary);
        box-shadow: var(--shadow-sm);
      }

      &:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    }

    .content {
      min-width: 0;
      flex: 1;
      outline: none;
    }
  }
</style>
