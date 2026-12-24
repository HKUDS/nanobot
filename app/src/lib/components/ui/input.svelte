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
      padding-inline: var(--space-3);
      border-radius: var(--radius-md);
      border: 1px solid var(--border-default);
      background: var(--surface-elevated);
      color: var(--ink-primary);
      font-size: var(--text-sm);
      transition:
        border-color var(--duration-fast) var(--ease-out),
        background-color var(--duration-fast) var(--ease-out);

      &::placeholder {
        color: var(--ink-muted);
      }

      &:hover:not(:disabled) {
        border-color: var(--border-strong);
      }

      &:focus-visible {
        border-color: var(--border-focus);
        outline: none;
        box-shadow: 0 0 0 2px var(--accent-soft);
      }

      &:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
    }
  }
</style>
