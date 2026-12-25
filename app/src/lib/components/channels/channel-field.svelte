<script lang="ts">
  import Undo2 from '@lucide/svelte/icons/undo-2'
  import X from '@lucide/svelte/icons/x'

  import Field from '#lib/components/settings/field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import Select from '#lib/components/ui/select.svelte'
  import Switch from '#lib/components/ui/switch.svelte'
  import Textarea from '#lib/components/ui/textarea.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { ChannelDraft } from '#lib/state/channel-form.svelte.js'
  import type { ChannelText } from '#lib/types/channel-pack.js'
  import type { ChannelSetupContractField } from '#lib/types/channels.js'
  import { labelOf } from '#lib/utils/channel-check.js'

  interface Props {
    field: ChannelSetupContractField
    draft: ChannelDraft
    text: ChannelText
  }

  let { field, draft, text }: Props = $props()

  const own = $derived(
    text.setup?.fields?.[field.field.replaceAll('.', '_')],
  )
  const label = $derived(labelOf(text, field.field))
  const value = $derived(draft.get(field))
  const secret = $derived(field.kind === 'secret')
  const saved = $derived(secret && draft.isSaved(field))
  const removed = $derived(draft.isRemoved(field))
  const placeholder = $derived(
    saved && !removed
      ? m.abilities_key_saved({ hint: '••••' })
      : own?.placeholder,
  )
  const hint = $derived.by(() => {
    if (removed) return m.channel_secret_removed()
    if (draft.isMissing(field)) return m.channel_needed()
    return field.field === 'allowFrom' ? m.channel_everyone() : undefined
  })
  const secretAction = $derived(
    removed ? m.channel_secret_keep() : m.channel_secret_remove(),
  )

  function set(next: string) {
    draft.set(field, next)
  }
</script>

<Field {label} {hint} wide={field.kind === 'json'}>
  {#if field.kind === 'bool'}
    <Switch
      checked={value === 'true'}
      aria-label={label}
      onCheckedChange={(on) => set(String(on))}
    />
  {:else if field.kind === 'enum'}
    <Select
      {value}
      options={field.choices.map((choice) => ({
        value: choice,
        label: own?.choices?.[choice] ?? choice,
      }))}
      placeholder={own?.placeholder}
      aria-label={label}
      onValueChange={set}
    />
  {:else if field.kind === 'json'}
    <Textarea
      {value}
      rows={3}
      {placeholder}
      aria-label={label}
      onValueChange={set}
    />
  {:else}
    <div class="text">
      <Input
        {value}
        type={secret ? 'password' : 'text'}
        autocomplete={secret ? 'new-password' : 'off'}
        {placeholder}
        aria-label={label}
        onValueChange={set}
      />
      {#if saved && (removed || !value)}
        <Button
          variant="ghost"
          icon
          aria-label={secretAction}
          title={secretAction}
          onclick={() =>
            removed ? draft.keep(field) : draft.remove(field)
          }
        >
          {#if removed}
            <Undo2 size={15} aria-hidden="true" />
          {:else}
            <X size={15} aria-hidden="true" />
          {/if}
        </Button>
      {/if}
    </div>
  {/if}
</Field>

<style>
  .text {
    display: flex;
    gap: 0.25rem;
    align-items: center;
    width: 17rem;
    max-width: 100%;
  }
</style>
