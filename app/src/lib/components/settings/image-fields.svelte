<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { fromJsonText, toJsonText } from '#lib/utils/json-text.js'

  import ChoiceField from './choice-field.svelte'
  import NumberField from './number-field.svelte'
  import ProviderChoice from './provider-choice.svelte'
  import RuntimeField from './runtime-field.svelte'
  import SwitchField from './switch-field.svelte'
  import TextField from './text-field.svelte'

  const RATIOS = ['1:1', '4:3', '3:2', '16:9', '21:9', '3:4', '2:3', '9:16']
  const SIZES = ['1K', '2K', '4K', '1024x1024', '1536x1024', '1024x1536']

  const host = getHost()
  const images = $derived(host().settings?.image_generation)
  const provider = $derived(
    images?.providers.find(({ name }) => name === images.provider),
  )

  /**
   * All of it goes together, the way the gateway wants it.
   */
  function save(change: Record<string, unknown>) {
    if (!images) return undefined
    return host().change('image_generation.update', {
      enabled: images.enabled,
      provider: images.provider,
      model: images.model,
      default_aspect_ratio: images.default_aspect_ratio,
      default_image_size: images.default_image_size,
      max_images_per_turn: images.max_images_per_turn,
      ...change,
    })
  }

  function saveProvider(name: string) {
    const next = images?.providers.find((item) => item.name === name)
    return save({
      provider: name,
      model: next?.default_model ?? images?.model,
    })
  }

  function optionsOf(known: readonly string[], value: string) {
    return [...new Set([...known, value])].map((item) => ({
      value: item,
      label: item,
    }))
  }
</script>

{#if images}
  <SwitchField
    label={m.abilities_images_make()}
    value={images.enabled}
    onSave={(enabled) => save({ enabled })}
  />
  {#if images.enabled}
    <ProviderChoice
      value={images.provider}
      providers={images.providers}
      onSave={saveProvider}
    />
    {#if provider?.models?.length}
      <ChoiceField
        label={m.abilities_model()}
        value={images.model}
        options={optionsOf(provider.models, images.model)}
        onSave={(model) => save({ model })}
      />
    {:else}
      <TextField
        label={m.abilities_model()}
        value={images.model}
        onSave={(model) => save({ model })}
      />
    {/if}
    <ChoiceField
      label={m.abilities_ratio()}
      value={images.default_aspect_ratio}
      options={optionsOf(RATIOS, images.default_aspect_ratio)}
      onSave={(value) => save({ default_aspect_ratio: value })}
    />
    <ChoiceField
      label={m.abilities_size()}
      value={images.default_image_size}
      options={optionsOf(SIZES, images.default_image_size)}
      onSave={(value) => save({ default_image_size: value })}
    />
    <NumberField
      label={m.abilities_count()}
      value={images.max_images_per_turn}
      onSave={(value) => save({ max_images_per_turn: value })}
    />
    <RuntimeField
      path="tools.image_generation.save_dir"
      label={m.abilities_folder()}
    />
    {#if images.request_overrides_supported}
      <TextField
        label={m.model_headers()}
        value={toJsonText(images.extra_headers)}
        placeholder={'{"X-Header": "value"}'}
        lines
        onSave={(text) => save({ extraHeaders: fromJsonText(text) })}
      />
      <TextField
        label={m.model_body()}
        value={toJsonText(images.extra_body)}
        placeholder={'{"quality": "high"}'}
        lines
        onSave={(text) => save({ extraBody: fromJsonText(text) })}
      />
    {/if}
  {/if}
{/if}
