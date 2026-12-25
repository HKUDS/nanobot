<script lang="ts">
  import Field from '#lib/components/settings/field.svelte'
  import Switch from '#lib/components/ui/switch.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { ProviderForm } from '#lib/state/provider-form.svelte.js'
  import { readJson, toJsonText } from '#lib/utils/json-text.js'

  import {
    applyProviderRequestOption,
    isProviderRequestOptionEnabled,
    type ProviderRequestOptionId,
    providerRequestOptions,
    type ProviderRequestOptionSpec,
  } from '../../../../../packages/client-events/provider-catalog'

  interface Props {
    form: ProviderForm
  }

  let { form }: Props = $props()

  const options = $derived(
    form.row
      ? providerRequestOptions(
          form.row.name,
          form.row.provider_api_configurable === true,
        )
      : [],
  )
  const body = $derived(readJson(form.body))

  const SAY: Record<
    ProviderRequestOptionId,
    { label: () => string; hint: () => string }
  > = {
    codex_fast: {
      label: m.option_codex_fast,
      hint: m.option_codex_fast_hint,
    },
    openai_search: {
      label: m.option_openai_search,
      hint: m.option_openai_search_hint,
    },
    grok_x_search: {
      label: m.option_grok_x_search,
      hint: m.option_grok_x_search_hint,
    },
  }

  /**
   * It is part of the extra request body, which can be written by hand too.
   */
  function turn(option: ProviderRequestOptionSpec, on: boolean) {
    const next = applyProviderRequestOption(option, body, on)
    form.body = toJsonText(next.extraBody)
    if (next.forceResponses) {
      form.api = {
        supported_apis: ['responses'],
        preferred_api: 'responses',
      }
    }
  }
</script>

{#each options as option (option.id)}
  {const { label, hint } = $derived(SAY[option.id])}
  <Field label={label()} hint={hint()}>
    <Switch
      checked={isProviderRequestOptionEnabled(option, body)}
      disabled={!body}
      aria-label={label()}
      onCheckedChange={(on) => turn(option, on)}
    />
  </Field>
{/each}
