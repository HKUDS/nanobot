<script lang="ts">
  import { Switch } from 'bits-ui'

  interface Props {
    'checked'?: boolean
    'id'?: string
    'disabled'?: boolean
    'aria-label'?: string
    'onCheckedChange'?: (checked: boolean) => void
    'class'?: string
  }

  let {
    checked = $bindable(false),
    id,
    disabled = false,
    'aria-label': ariaLabel,
    onCheckedChange,
    'class': className = '',
  }: Props = $props()
</script>

<Switch.Root bind:checked {id} {disabled} {onCheckedChange}>
  {#snippet child({ props })}
    <button {...props} aria-label={ariaLabel} class="switch {className}">
      <Switch.Thumb>
        {#snippet child({ props: thumbProps })}
          <span {...thumbProps} class="thumb"></span>
        {/snippet}
      </Switch.Thumb>
    </button>
  {/snippet}
</Switch.Root>

<style>
  @layer components {
    .switch {
      position: relative;
      display: inline-flex;
      align-items: center;
      width: 2.25rem;
      height: 1.25rem;
      padding: 2px;
      border-radius: var(--radius-full);
      border: 1px solid var(--border-default);
      background: var(--surface-subtle);
      cursor: pointer;
      transition:
        background-color var(--duration-fast) var(--ease-out),
        border-color var(--duration-fast) var(--ease-out);

      &[data-state='checked'] {
        background: var(--accent-solid);
        border-color: var(--accent-solid);
      }

      &:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    }

    .thumb {
      display: block;
      width: 0.9375rem;
      height: 0.9375rem;
      border-radius: var(--radius-full);
      background: var(--surface-elevated);
      box-shadow: var(--shadow-sm);
      transition: transform var(--duration-fast) var(--ease-out);

      &[data-state='checked'] {
        transform: translateX(1rem);
        background: var(--accent-ink);
      }
    }
  }
</style>
