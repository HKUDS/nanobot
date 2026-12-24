<script lang="ts">
  import { Toggle } from 'bits-ui'
  import type { Snippet } from 'svelte'

  interface Props {
    'pressed'?: boolean
    'disabled'?: boolean
    'aria-label'?: string
    'onPressedChange'?: (pressed: boolean) => void
    'class'?: string
    'children'?: Snippet
  }

  let {
    pressed = $bindable(false),
    disabled = false,
    'aria-label': ariaLabel,
    onPressedChange,
    'class': className = '',
    children,
  }: Props = $props()
</script>

<Toggle.Root bind:pressed {disabled} {onPressedChange}>
  {#snippet child({ props })}
    <button {...props} aria-label={ariaLabel} class="toggle {className}">
      {@render children?.()}
    </button>
  {/snippet}
</Toggle.Root>

<style>
  @layer components {
    .toggle {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: var(--space-1);
      height: var(--control-md);
      padding-inline: var(--space-3);
      border-radius: var(--radius-md);
      border: 1px solid transparent;
      background: transparent;
      color: var(--ink-secondary);
      font-size: var(--text-sm);
      font-weight: 500;
      cursor: pointer;
      user-select: none;
      transition:
        background-color var(--duration-fast) var(--ease-out),
        color var(--duration-fast) var(--ease-out),
        border-color var(--duration-fast) var(--ease-out);

      &:hover:not(:disabled) {
        background: var(--surface-hover);
        color: var(--ink-primary);
      }

      &[data-state='on'] {
        background: var(--accent-soft);
        border-color: var(--border-default);
        color: var(--ink-primary);
      }

      &:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    }
  }
</style>
