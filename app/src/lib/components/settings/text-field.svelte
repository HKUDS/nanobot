<script lang="ts">
  import Input from '#lib/components/ui/input.svelte'
  import Textarea from '#lib/components/ui/textarea.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { messageOf } from '#lib/utils/guard.js'

  import Field from './field.svelte'

  interface Props {
    label: string
    hint?: string
    value: string
    placeholder?: string
    /**
     * Never shown again once it is saved.
     */
    secret?: boolean
    /**
     * Several, one on each line.
     */
    lines?: boolean
    disabled?: boolean
    onSave: (value: string) => unknown
  }

  let {
    label,
    hint,
    value,
    placeholder,
    secret = false,
    lines = false,
    disabled,
    onSave,
  }: Props = $props()

  let draft = $derived(value)
  let problem = $state<string>()

  /**
   * Leaving the field is saying that it is done.
   */
  async function save() {
    if (draft.trim() === value) return
    try {
      await onSave(draft.trim())
      problem = undefined
      if (secret) draft = ''
    } catch (error) {
      problem = messageOf(error) || m.field_invalid()
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter') void save()
    if (event.key !== 'Escape') return
    draft = value
    problem = undefined
  }
</script>

<Field {label} {hint} {problem} wide={lines}>
  <div
    class="text"
    data-lines={lines || undefined}
    onfocusout={() => void save()}
  >
    {#if lines}
      <Textarea
        bind:value={draft}
        rows={Math.min(8, Math.max(2, draft.split('\n').length))}
        placeholder={placeholder ?? m.field_one_per_line()}
        {disabled}
        aria-label={label}
      />
    {:else}
      <Input
        bind:value={draft}
        type={secret ? 'password' : 'text'}
        autocomplete={secret ? 'new-password' : 'off'}
        placeholder={placeholder ?? m.field_unset()}
        {disabled}
        aria-label={label}
        onkeydown={handleKeydown}
      />
    {/if}
  </div>
</Field>

<style>
  @layer components {
    .text {
      width: 16rem;
      max-width: 100%;

      &[data-lines] {
        width: 100%;
        font-family: var(--font-mono);
      }
    }
  }
</style>
