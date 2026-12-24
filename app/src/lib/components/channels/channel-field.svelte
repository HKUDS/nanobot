<script lang="ts">
  import Field from '#lib/components/settings/field.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import Select from '#lib/components/ui/select.svelte'
  import Switch from '#lib/components/ui/switch.svelte'
  import Textarea from '#lib/components/ui/textarea.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { ChannelDraft } from '#lib/state/channel-form.svelte.js'
  import type { ChannelText } from '#lib/types/channel-pack.js'
  import type { ChannelSetupContractField } from '#lib/types/channels.js'

  interface Props {
    field: ChannelSetupContractField
    draft: ChannelDraft
    text: ChannelText
  }

  let { field, draft, text }: Props = $props()

  const own = $derived(
    text.setup?.fields?.[field.field.replaceAll('.', '_')],
  )
  const label = $derived(own?.label ?? field.field)
  const value = $derived(draft.get(field))
  const secret = $derived(field.kind === 'secret')
  const placeholder = $derived(
    secret && draft.isSaved(field)
      ? m.abilities_key_saved({ hint: '••••' })
      : own?.placeholder,
  )
  const hint = $derived(
    field.field === 'allowFrom' ? m.channel_everyone() : undefined,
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
    </div>
  {/if}
</Field>

<style>
  .text {
    width: 17rem;
    max-width: 100%;
  }
</style>
