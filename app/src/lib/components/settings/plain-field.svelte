<script lang="ts">
  import type { Snippet } from 'svelte'
  import type { HTMLInputAttributes } from 'svelte/elements'

  import Input from '#lib/components/ui/input.svelte'
  import Textarea from '#lib/components/ui/textarea.svelte'

  import Field from './field.svelte'

  interface Props {
    label: string
    hint?: string
    value: string
    placeholder?: string
    type?: HTMLInputAttributes['type']
    /**
     * Longer, and exact: such as an object in JSON.
     */
    code?: boolean
    /**
     * Another way to fill it in.
     */
    tail?: Snippet
    onLeave?: () => void
  }

  let {
    label,
    hint,
    value = $bindable(),
    placeholder,
    type = 'text',
    code = false,
    tail,
    onLeave,
  }: Props = $props()
</script>

<!-- Part of a form that is saved as a whole. -->
<Field {label} {hint} wide={code}>
  <div class="plain" data-code={code || undefined} onfocusout={onLeave}>
    {#if code}
      <Textarea bind:value rows={3} {placeholder} aria-label={label} />
    {:else}
      <Input
        bind:value
        {type}
        {placeholder}
        autocomplete={type === 'password' ? 'new-password' : 'off'}
        aria-label={label}
      />
      {@render tail?.()}
    {/if}
  </div>
</Field>

<style>
  @layer components {
    .plain {
      display: flex;
      gap: 0.25rem;
      align-items: center;
      width: 17rem;
      max-width: 100%;

      &[data-code] {
        width: 100%;
        font-family: var(--font-mono);
      }
    }
  }
</style>
