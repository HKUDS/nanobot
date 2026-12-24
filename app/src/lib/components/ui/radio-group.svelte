<script lang="ts">
  import { RadioGroup } from 'bits-ui'

  import type { OptionItem } from '#lib/types/ui.js'

  interface Props {
    value?: string
    options: readonly OptionItem[]
    disabled?: boolean
    orientation?: 'horizontal' | 'vertical'
    onValueChange?: (value: string) => void
    class?: string
  }

  let {
    value = $bindable(''),
    options,
    disabled = false,
    orientation = 'vertical',
    onValueChange,
    class: className = '',
  }: Props = $props()
</script>

<RadioGroup.Root bind:value {disabled} {orientation} {onValueChange}>
  {#snippet child({ props })}
    <div {...props} class="group {className}">
      {#each options as option (option.value)}
        <label class="option" data-disabled={option.disabled || disabled}>
          <RadioGroup.Item value={option.value} disabled={option.disabled}>
            {#snippet child({ props: itemProps, checked })}
              <button {...itemProps} class="item">
                {#if checked}
                  <span class="dot"></span>
                {/if}
              </button>
            {/snippet}
          </RadioGroup.Item>
          <span class="copy">
            <span class="label">{option.label}</span>
            {#if option.description}
              <span class="desc">{option.description}</span>
            {/if}
          </span>
        </label>
      {/each}
    </div>
  {/snippet}
</RadioGroup.Root>

<style>
  @layer components {
    .group {
      display: flex;
      flex-direction: column;
      gap: var(--space-2);

      &[data-orientation='horizontal'] {
        flex-direction: row;
        flex-wrap: wrap;
        gap: var(--space-4);
      }
    }

    .option {
      display: inline-flex;
      align-items: flex-start;
      gap: var(--space-2);
      cursor: pointer;

      &[data-disabled='true'] {
        opacity: 0.45;
        cursor: not-allowed;
      }
    }

    .item {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.0625rem;
      height: 1.0625rem;
      margin-block-start: 2px;
      padding: 0;
      border-radius: var(--radius-full);
      border: 1px solid var(--border-strong);
      background: var(--surface-elevated);
      cursor: inherit;
      flex-shrink: 0;
      transition: border-color var(--duration-fast) var(--ease-out);

      &[data-state='checked'] {
        border-color: var(--accent-solid);
      }
    }

    .dot {
      width: 0.5rem;
      height: 0.5rem;
      border-radius: var(--radius-full);
      background: var(--accent-solid);
    }

    .copy {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .label {
      font-size: var(--text-sm);
      font-weight: 500;
      color: var(--ink-primary);
    }

    .desc {
      font-size: var(--text-xs);
      color: var(--ink-secondary);
    }
  }
</style>
