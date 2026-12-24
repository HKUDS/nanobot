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
      flex-shrink: 0;
      align-items: center;
      width: calc(var(--mark) * 2 - 4px);
      height: var(--mark);
      padding: 2px;
      border-radius: 5px;
      corner-shape: round;
      background: var(--edge);
      cursor: default;
      transition: background-color 160ms linear;

      &::after {
        content: '';
        position: absolute;
        inset: -8px;
      }

      &[data-state='checked'] {
        background: var(--inverse);
      }

      &:disabled {
        opacity: 0.4;
      }
    }

    /* The logo's eye: it looks one way or the other. */
    .thumb {
      width: calc(var(--mark) / 2);
      height: calc(var(--mark) - 4px);
      margin-inline: 2px;
      border-radius: var(--radius-full);
      corner-shape: round;
      background: oklch(1 0 0);
      transition:
        translate 200ms var(--glide),
        background-color 160ms linear;

      &[data-state='checked'] {
        /* Track, less its padding, the thumb and the thumb's margins. */
        translate: calc(var(--mark) * 1.5 - 12px);
        background: var(--ink-inverse);
      }
    }
  }
</style>
