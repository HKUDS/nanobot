<script lang="ts">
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
  {#snippet child({ props })}
    <button {...props} aria-label={ariaLabel} class="checkbox {className}">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path class="tick" pathLength="1" d="M4.25 8.25 7 11 11.75 5.25" />
        <path class="dash" pathLength="1" d="M4.5 8h7" />
      </svg>
    </button>
  {/snippet}
</Checkbox.Root>

<style>
  @layer components {
    /* Whole pixels and a plain arc: at this size smoothing is only blur. */
    .checkbox {
      position: relative;
      flex-shrink: 0;
      width: var(--mark);
      height: var(--mark);
      border-radius: var(--radius-xs);
      corner-shape: round;
      box-shadow: inset 0 0 0 1px var(--edge);
      color: var(--ink-inverse);
      cursor: default;
      transition:
        background-color var(--time-tint) linear,
        box-shadow var(--time-tint) linear;

      /* Comfortable target around a small mark. */
      &::after {
        content: '';
        position: absolute;
        inset: -8px;
      }

      &:hover {
        box-shadow: inset 0 0 0 1px var(--ink-3);
      }

      &:active {
        background: var(--well-hover);
      }

      &[data-state='checked'],
      &[data-state='indeterminate'] {
        background: var(--inverse);
        box-shadow: none;
      }

      &:disabled {
        opacity: 0.4;
      }
    }

    svg {
      display: block;
      width: var(--mark);
      height: var(--mark);
    }

    path {
      fill: none;
      stroke: currentColor;
      stroke-width: 1.75;
      stroke-linecap: round;
      stroke-linejoin: round;
      stroke-dasharray: 1 1.4;
      stroke-dashoffset: 1.2;
      transition: stroke-dashoffset var(--time-leave) var(--leave);

      .checkbox[data-state='checked'] &.tick,
      .checkbox[data-state='indeterminate'] &.dash {
        stroke-dashoffset: 0;
        transition: stroke-dashoffset 200ms var(--glide);
      }
    }
  }
</style>
