<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'

  import NumberField from './number-field.svelte'
  import ProviderChoice from './provider-choice.svelte'
  import SwitchField from './switch-field.svelte'
  import TextField from './text-field.svelte'

  const host = getHost()
  const voice = $derived(host().settings?.transcription)

  function save(change: Record<string, unknown>) {
    if (!voice) return undefined
    return host().change('transcription.update', {
      enabled: voice.enabled,
      provider: voice.provider,
      model: voice.model,
      language: voice.language ?? '',
      max_duration_sec: voice.max_duration_sec,
      max_upload_mb: voice.max_upload_mb,
      ...change,
    })
  }
</script>

{#if voice}
  <SwitchField
    label={m.abilities_dictate()}
    value={voice.enabled}
    onSave={(enabled) => save({ enabled })}
  />
  {#if voice.enabled}
    <ProviderChoice
      value={voice.provider}
      providers={voice.providers}
      onSave={(provider) => save({ provider })}
    />
    <TextField
      label={m.abilities_model()}
      value={voice.model}
      onSave={(model) => save({ model })}
    />
    <TextField
      label={m.abilities_spoken()}
      hint={m.abilities_spoken_hint()}
      value={voice.language ?? ''}
      onSave={(language) => save({ language })}
    />
    <NumberField
      label={m.abilities_longest()}
      value={voice.max_duration_sec}
      unit={m.field_seconds()}
      onSave={(value) => save({ max_duration_sec: value })}
    />
    <NumberField
      label={m.abilities_largest()}
      value={voice.max_upload_mb}
      unit="MB"
      onSave={(value) => save({ max_upload_mb: value })}
    />
  {/if}
{/if}
