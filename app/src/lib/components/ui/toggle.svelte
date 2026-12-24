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
      gap: 0.375rem;
      height: var(--control-md);
      padding-inline: 0.625rem;
      border-radius: var(--radius-md);
      color: var(--ink-2);
      font-size: var(--text-sm);
      font-weight: 500;
      line-height: var(--line-sm);
      white-space: nowrap;
      cursor: default;
      user-select: none;
      transition:
        background-color var(--time-tint) linear,
        color var(--time-tint) linear;

      &:hover {
        background: var(--hover);
        color: var(--ink);
      }

      &[data-state='on'] {
        background: var(--well-hover);
        box-shadow: var(--cut);
        color: var(--ink);
      }

      &:disabled {
        opacity: 0.4;
        pointer-events: none;
      }
    }
  }
</style>
