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
                          <span class="sign" aria-hidden="true">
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
                    <div class="inner">
                      <div class="copy">
                        {@render item.content()}
                      </div>
                    </div>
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
    }

    .item {
      & + & {
        border-block-start: 1px solid var(--line);
      }

      &[data-disabled] {
        opacity: 0.4;
        pointer-events: none;
      }
    }

    .trigger {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-3);
      width: 100%;
      min-height: 2.5rem;
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      font-weight: 500;
      text-align: start;
      cursor: default;
    }

    .sign {
      display: grid;
      color: var(--ink-3);
      transition:
        rotate var(--time-move) var(--glide),
        color var(--time-tint) linear;

      .trigger:hover & {
        color: var(--ink);
      }

      .trigger[data-state='open'] & {
        rotate: 180deg;
      }
    }

    .content {
      display: grid;
      grid-template-rows: 1fr;
      transition:
        grid-template-rows var(--time-move) var(--glide),
        opacity 180ms linear;

      &[data-starting-style],
      &[data-ending-style] {
        grid-template-rows: 0fr;
        opacity: 0;
      }
    }

    .inner {
      min-height: 0;
      overflow: hidden;
    }

    .copy {
      padding: 0 var(--space-8) var(--space-4) 0;
      font-size: var(--text-sm);
      color: var(--ink-2);
    }
  }
</style>
