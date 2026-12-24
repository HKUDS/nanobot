<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'

  import ChoiceField from './choice-field.svelte'
  import NumberField from './number-field.svelte'
  import RuntimeField from './runtime-field.svelte'
  import SwitchField from './switch-field.svelte'
  import TextField from './text-field.svelte'

  const host = getHost()
  const search = $derived(host().settings?.web_search)
  const web = $derived(host().settings?.web)
  const credential = $derived(
    search?.providers.find(({ name }) => name === search.provider)
      ?.credential,
  )

  function save(change: Record<string, unknown>) {
    return host().change('web_search.update', {
      provider: search?.provider,
      ...change,
    })
  }
</script>

{#if search && web}
  <RuntimeField path="tools.web.enable" label={m.abilities_web_use()} />
  {#if web.enable}
    <ChoiceField
      label={m.abilities_search_with()}
      value={search.provider}
      options={search.providers.map(({ name, label }) => ({
        value: name,
        label,
      }))}
      onSave={(provider) => save({ provider })}
    />
    {#if credential?.endsWith('api_key')}
      <TextField
        label={m.abilities_key()}
        value=""
        secret
        placeholder={
          search.api_key_hint
            ? m.abilities_key_saved({ hint: search.api_key_hint })
            : m.field_unset()
        }
        onSave={(value) => save({ api_key: value })}
      />
    {/if}
    {#if credential === 'base_url'}
      <TextField
        label={m.abilities_url()}
        value={search.base_url ?? ''}
        onSave={(value) => save({ base_url: value })}
      />
    {/if}
    <NumberField
      label={m.abilities_results()}
      value={search.max_results}
      onSave={(value) => save({ max_results: value })}
    />
    <NumberField
      label={m.abilities_timeout()}
      value={search.timeout}
      unit={m.field_seconds()}
      onSave={(value) => save({ timeout: value })}
    />
    <SwitchField
      label={m.abilities_reader()}
      hint={m.abilities_reader_hint()}
      value={web.fetch.use_jina_reader}
      onSave={(value) => save({ use_jina_reader: value })}
    />
    <RuntimeField path="tools.web.use_proxy" label={m.abilities_proxy()} />
    <RuntimeField path="tools.web.user_agent" label={m.abilities_agent()} />
  {/if}
{/if}
