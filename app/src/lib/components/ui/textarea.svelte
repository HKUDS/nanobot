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
      display: block;
      min-height: calc(var(--control-md) * 2);
      max-height: 20rem;
      padding: 0.375rem 0.625rem;
      resize: none;
      field-sizing: content;
      line-height: var(--line-sm);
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
        line-height: var(--line-lg);
      }
    }
  }
</style>
