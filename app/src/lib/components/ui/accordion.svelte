<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down'
  import { Accordion } from 'bits-ui'

  import type { DisclosureItem } from '#lib/types/ui.js'

  interface Props {
    value?: string
    items: readonly DisclosureItem[]
    disabled?: boolean
    onValueChange?: (value: string) => void
    class?: string
  }

  let {
    value = $bindable(''),
    items,
    disabled = false,
    onValueChange,
    class: className = '',
  }: Props = $props()
</script>

<Accordion.Root type="single" bind:value {disabled} {onValueChange}>
  {#snippet child({ props })}
    <div {...props} class="accordion {className}">
      {#each items as item (item.value)}
        <Accordion.Item value={item.value} disabled={item.disabled}>
          {#snippet child({ props: itemProps })}
            <div {...itemProps} class="item">
              <Accordion.Header>
                {#snippet child({ props: headerProps })}
                  <div {...headerProps} class="header">
                    <Accordion.Trigger>
                      {#snippet child({ props: triggerProps })}
                        <button {...triggerProps} class="trigger">
                          <span>{item.label}</span>
                          <span class="chevron" aria-hidden="true">
                            <ChevronDown size={14} />
                          </span>
                        </button>
                      {/snippet}
                    </Accordion.Trigger>
                  </div>
                {/snippet}
              </Accordion.Header>

              <Accordion.Content>
                {#snippet child({ props: contentProps })}
                  <div {...contentProps} class="content">
                    {@render item.content()}
                  </div>
                {/snippet}
              </Accordion.Content>
            </div>
          {/snippet}
        </Accordion.Item>
      {/each}
    </div>
  {/snippet}
</Accordion.Root>

<style>
  @layer components {
    .accordion {
      display: flex;
      flex-direction: column;
      border-block-start: 1px solid var(--border-subtle);
    }

    .item {
      border-block-end: 1px solid var(--border-subtle);
    }

    .header {
      display: flex;
    }

    .trigger {
      display: flex;
      flex: 1;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-3);
      padding-block: var(--space-3);
      border: none;
      background: transparent;
      color: var(--ink-primary);
      font-size: var(--text-sm);
      font-weight: 500;
      text-align: start;
      cursor: pointer;

      &:hover:not(:disabled) {
        color: var(--ink-secondary);
      }

      &[data-state='open'] .chevron {
        transform: rotate(180deg);
      }

      &:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    }

    .chevron {
      display: inline-flex;
      flex-shrink: 0;
      color: var(--ink-muted);
      transition: transform var(--duration-fast) var(--ease-out);
    }

    .content {
      padding-block-end: var(--space-3);
      color: var(--ink-secondary);
      font-size: var(--text-sm);
    }
  }
</style>
