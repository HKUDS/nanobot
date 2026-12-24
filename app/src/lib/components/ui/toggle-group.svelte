<script lang="ts">
  import { ToggleGroup } from 'bits-ui'

  import type { OptionItem } from '#lib/types/ui.js'

  interface Props {
    value?: string
    options: readonly OptionItem[]
    disabled?: boolean
    onValueChange?: (value: string) => void
    class?: string
  }

  let {
    value = $bindable(''),
    options,
    disabled = false,
    onValueChange,
    class: className = '',
  }: Props = $props()
</script>

<ToggleGroup.Root type="single" bind:value {disabled} {onValueChange}>
  {#snippet child({ props })}
    <div {...props} class="group {className}">
      {#each options as option (option.value)}
        <ToggleGroup.Item value={option.value} disabled={option.disabled}>
          {#snippet child({ props: itemProps })}
            <button {...itemProps} class="item">
              {option.label}
            </button>
          {/snippet}
        </ToggleGroup.Item>
      {/each}
    </div>
  {/snippet}
</ToggleGroup.Root>

<style>
  @layer components {
    .group {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2px;
      border-radius: var(--radius-md);
      border: 1px solid var(--border-subtle);
      background: var(--surface-subtle);
    }

    .item {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: calc(var(--control-sm) - 2px);
      padding-inline: var(--space-3);
      border: none;
      border-radius: calc(var(--radius-md) - 2px);
      background: transparent;
      color: var(--ink-secondary);
      font-size: var(--text-xs);
      font-weight: 500;
      cursor: pointer;
      transition:
        background-color var(--duration-fast) var(--ease-out),
        color var(--duration-fast) var(--ease-out),
        box-shadow var(--duration-fast) var(--ease-out);

      &:hover:not(:disabled) {
        color: var(--ink-primary);
      }

      &[data-state='on'] {
        background: var(--surface-elevated);
        color: var(--ink-primary);
        box-shadow: var(--shadow-sm);
      }

      &:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    }
  }
</style>
