<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right'
  import { Collapsible } from 'bits-ui'
  import type { Snippet } from 'svelte'

  interface Props {
    open?: boolean
    label?: string
    disabled?: boolean
    trigger?: Snippet
    children?: Snippet
    class?: string
  }

  let {
    open = $bindable(false),
    label,
    disabled = false,
    trigger,
    children,
    class: className = '',
  }: Props = $props()
</script>

<Collapsible.Root bind:open {disabled}>
  {#snippet child({ props })}
    <div {...props} class="collapsible {className}">
      <Collapsible.Trigger>
        {#snippet child({ props: triggerProps })}
          <button {...triggerProps} class="trigger">
            <span class="chevron" aria-hidden="true">
              <ChevronRight size={14} />
            </span>
            {#if trigger}
              {@render trigger()}
            {:else if label}
              <span>{label}</span>
            {/if}
          </button>
        {/snippet}
      </Collapsible.Trigger>

      <Collapsible.Content>
        {#snippet child({ props: contentProps })}
          <div {...contentProps} class="content">
            {@render children?.()}
          </div>
        {/snippet}
      </Collapsible.Content>
    </div>
  {/snippet}
</Collapsible.Root>

<style>
  @layer components {
    .collapsible {
      display: flex;
      flex-direction: column;
      gap: var(--space-1);
    }

    .trigger {
      display: inline-flex;
      align-items: center;
      gap: var(--space-2);
      padding: var(--space-1) var(--space-2);
      border: none;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--ink-secondary);
      font-size: var(--text-sm);
      font-weight: 500;
      cursor: pointer;
      width: fit-content;
      transition:
        background-color var(--duration-fast) var(--ease-out),
        color var(--duration-fast) var(--ease-out);

      &:hover:not(:disabled) {
        background: var(--surface-hover);
        color: var(--ink-primary);
      }

      &[data-state='open'] .chevron {
        transform: rotate(90deg);
      }

      &:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    }

    .chevron {
      display: inline-flex;
      flex-shrink: 0;
      transition: transform var(--duration-fast) var(--ease-out);
    }

    .content {
      padding-inline-start: var(--space-5);
    }
  }
</style>
