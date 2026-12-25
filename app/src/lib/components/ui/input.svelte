<script lang="ts">
  import { Input } from 'bits-ui'
  import type { HTMLInputAttributes } from 'svelte/elements'

  interface Props {
    'value'?: string
    'id'?: string
    'type'?: HTMLInputAttributes['type']
    'placeholder'?: string
    'disabled'?: boolean
    'readonly'?: boolean
    'autocomplete'?: HTMLInputAttributes['autocomplete']
    'aria-label'?: string
    'onValueChange'?: (value: string) => void
    'onkeydown'?: HTMLInputAttributes['onkeydown']
    'class'?: string
  }

  let {
    value = $bindable(''),
    id,
    type = 'text',
    placeholder,
    disabled = false,
    readonly = false,
    autocomplete,
    'aria-label': ariaLabel,
    onValueChange,
    onkeydown,
    'class': className = '',
  }: Props = $props()
</script>

<Input.Root
  bind:value
  {id}
  {type}
  {placeholder}
  {disabled}
  {readonly}
  {autocomplete}
  {onValueChange}
>
  {#snippet child({ props })}
    <input
      {...props}
      aria-label={ariaLabel}
      {onkeydown}
      class="input {className}"
    />
  {/snippet}
</Input.Root>

<style>
  @layer components {
    .input {
      width: 100%;
      height: var(--control-md);
      padding-inline: 0.625rem;
      border: none;
      border-radius: var(--radius-md);
      background: var(--well);
      box-shadow: var(--cut);
      font-size: var(--text-sm);
      transition:
        background-color var(--time-tint) linear,
        box-shadow var(--time-tint) linear;

      &::placeholder {
        color: var(--ink-3);
        opacity: 1;
      }

      &:hover:not(:disabled, :focus, :read-only) {
        background: var(--well-hover);
      }

      &:focus {
        outline: none;
        box-shadow: 0 0 0 2px var(--focus);
      }

      &:read-only {
        color: var(--ink-2);
      }

      &:disabled {
        opacity: 0.4;
      }

      /* 16px stops iOS from zooming the page on focus. */
      @media (pointer: coarse) {
        font-size: 1rem;
      }
    }
  }
</style>
