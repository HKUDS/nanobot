<script lang="ts">
  import { Textarea } from 'bits-ui'
  import type { HTMLTextareaAttributes } from 'svelte/elements'

  interface Props {
    'value'?: string
    'id'?: string
    'placeholder'?: string
    'rows'?: number
    'disabled'?: boolean
    'readonly'?: boolean
    'aria-label'?: string
    'onValueChange'?: (value: string) => void
    'onkeydown'?: HTMLTextareaAttributes['onkeydown']
    'class'?: string
  }

  let {
    value = $bindable(''),
    id,
    placeholder,
    rows,
    disabled = false,
    readonly = false,
    'aria-label': ariaLabel,
    onValueChange,
    onkeydown,
    'class': className = '',
  }: Props = $props()
</script>

<Textarea.Root
  bind:value
  {id}
  {placeholder}
  {disabled}
  {readonly}
  {onValueChange}
>
  {#snippet child({ props })}
    <textarea
      {...props}
      {rows}
      aria-label={ariaLabel}
      {onkeydown}
      class="textarea {className}"
    ></textarea>
  {/snippet}
</Textarea.Root>

<style>
  @layer components {
    .textarea {
      width: 100%;
      min-height: 5rem;
      padding: var(--space-2) var(--space-3);
      border-radius: var(--radius-md);
      border: 1px solid var(--border-default);
      background: var(--surface-elevated);
      color: var(--ink-primary);
      font-size: var(--text-sm);
      line-height: var(--leading-normal);
      resize: vertical;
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
