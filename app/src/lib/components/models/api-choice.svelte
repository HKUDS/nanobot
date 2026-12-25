<script lang="ts">
  import Field from '#lib/components/settings/field.svelte'
  import Select from '#lib/components/ui/select.svelte'
  import Switch from '#lib/components/ui/switch.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type {
    ModelAPIConfig,
    ModelRequestAPI,
    ProviderRequestAPI,
  } from '#lib/types/models.js'
  import { API_NAMES, isModelApi } from '#lib/utils/request-api.js'

  interface Props {
    /**
     * How requests are made. Without one, the gateway finds out itself.
     */
    value: ModelAPIConfig | null
    /**
     * What there is to choose from.
     */
    apis: readonly ProviderRequestAPI[] | undefined
    /**
     * Only the user knows what an endpoint of their own can do, so they say
     * all of it.
     */
    own?: boolean
  }

  let { value = $bindable(), apis = [], own = false }: Props = $props()

  const known = $derived(apis.filter(isModelApi))
  const supported = $derived(value?.supported_apis ?? (own ? known : []))
  const first = $derived(value?.preferred_api ?? supported[0])
  const options = $derived(
    (own ? supported : known).map((api) => ({
      value: api,
      label: API_NAMES[api],
    })),
  )

  function choose(name: string) {
    const api = known.find((item) => item === name)
    if (!api) value = null
    else if (own) value = { supported_apis: supported, preferred_api: api }
    else value = { supported_apis: [api], preferred_api: api }
  }

  function support(api: ModelRequestAPI, on: boolean) {
    const next = known.filter((item) =>
      item === api ? on : supported.includes(item),
    )
    value = {
      supported_apis: next,
      preferred_api: next.find((item) => item === first) ?? next[0],
    }
  }
</script>

{#if own}
  <Field label={m.api_supported()} wide>
    <div class="supported">
      {#each known as api (api)}
        {const on = $derived(supported.includes(api))}
        <Field label={API_NAMES[api]}>
          <Switch
            checked={on}
            disabled={on && supported.length === 1}
            aria-label={API_NAMES[api]}
            onCheckedChange={(next) => support(api, next)}
          />
        </Field>
      {/each}
    </div>
  </Field>
{/if}
{#if options.length > 1}
  <Field label={own ? m.api_first() : m.model_api()}>
    <Select
      value={first ?? 'auto'}
      options={
        own
          ? options
          : [{ value: 'auto', label: m.effort_auto() }, ...options]
      }
      aria-label={own ? m.api_first() : m.model_api()}
      onValueChange={choose}
    />
  </Field>
{/if}
{#if !own && first === 'responses' && known.includes('chat_completions')}
  <Field label={m.api_fallback()} hint={m.api_fallback_hint()}>
    <Switch
      checked={supported.includes('chat_completions')}
      aria-label={m.api_fallback()}
      onCheckedChange={(on) => support('chat_completions', on)}
    />
  </Field>
{/if}

<style>
  @layer components {
    .supported {
      flex: 1;
      padding-inline-start: 0.75rem;
      border-inline-start: 1px solid var(--line);
    }
  }
</style>
