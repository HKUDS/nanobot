<script lang="ts">
  import Check from '@lucide/svelte/icons/check'
  import Minus from '@lucide/svelte/icons/minus'
  import { Checkbox } from 'bits-ui'

  interface Props {
    'checked'?: boolean
    'indeterminate'?: boolean
    'id'?: string
    'disabled'?: boolean
    'aria-label'?: string
    'onCheckedChange'?: (checked: boolean) => void
    'class'?: string
  }

  let {
    checked = $bindable(false),
    indeterminate = $bindable(false),
    id,
    disabled = false,
    'aria-label': ariaLabel,
    onCheckedChange,
    'class': className = '',
  }: Props = $props()
</script>

<Checkbox.Root
  bind:checked
  bind:indeterminate
  {id}
  {disabled}
  {onCheckedChange}
>
  {#snippet child({ props, checked: isChecked, indeterminate: isMixed })}
    <button {...props} aria-label={ariaLabel} class="checkbox {className}">
      {#if isMixed}
        <Minus size={12} strokeWidth={2.5} aria-hidden="true" />
      {:else if isChecked}
        <Check size={12} strokeWidth={2.5} aria-hidden="true" />
      {/if}
    </button>
  {/snippet}
</Checkbox.Root>

<style>
  @layer components {
    .checkbox {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.0625rem;
      height: 1.0625rem;
      padding: 0;
      border-radius: var(--radius-xs);
      border: 1px solid var(--border-strong);
      background: var(--surface-elevated);
      color: var(--accent-ink);
      cursor: pointer;
      transition:
        background-color var(--duration-fast) var(--ease-out),
        border-color var(--duration-fast) var(--ease-out);

      &[data-state='checked'],
      &[data-state='indeterminate'] {
        background: var(--accent-solid);
        border-color: var(--accent-solid);
      }

      &:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    }
  }
</style>
