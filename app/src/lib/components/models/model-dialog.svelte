<script lang="ts">
  import Field from '#lib/components/settings/field.svelte'
  import PlainField from '#lib/components/settings/plain-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Collapsible from '#lib/components/ui/collapsible.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Select from '#lib/components/ui/select.svelte'
  import Switch from '#lib/components/ui/switch.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { ModelForm } from '#lib/state/model-form.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { effortName } from '#lib/utils/model.js'
  import { apiOptions } from '#lib/utils/request-api.js'

  import ModelFinder from './model-finder.svelte'

  interface Props {
    /**
     * What is being filled in. Nothing shows without one.
     */
    form: ModelForm | undefined
    isNew: boolean
    onClose: () => void
  }

  let { form, isNew, onClose }: Props = $props()

  const host = getHost()
  const providers = $derived(host().settings?.providers ?? [])
  const usable = $derived(
    providers.filter((row) => row.configured && row.model_selectable),
  )
  const provider = $derived(
    providers.find(({ name }) => name === form?.provider),
  )
  const efforts = $derived.by(() => {
    const known = form?.efforts.filter(Boolean) ?? []
    return known.length > 0 ? known : ['low', 'medium', 'high']
  })

  let saving = $state(false)

  async function save() {
    saving = true
    const verb = isNew ? 'create' : 'update'
    const saved = await attempt(async () =>
      host().change(`model_configuration.${verb}`, form?.payload),
    )
    saving = false
    if (saved) onClose()
  }
</script>

<Dialog
  open={form !== undefined}
  title={isNew ? m.model_new() : form?.name}
  size="lg"
  onOpenChange={(open) => {
    if (!open) onClose()
  }}
>
  {#if form}
    <Field label={m.abilities_provider()}>
      <Select
        value={form.provider}
        options={usable.map(({ name, label }) => ({ value: name, label }))}
        aria-label={m.abilities_provider()}
        onValueChange={(name) => form.switchTo(name)}
      />
    </Field>
    {#if form.provider}
      <Field label={m.model_id()} hint={m.model_id_hint()} wide>
        <ModelFinder
          provider={form.provider}
          value={form.model}
          onWrite={(model) => form.write(model)}
          onChoose={(model) => form.choose(model)}
        />
      </Field>
    {/if}
    <PlainField
      label={m.model_name()}
      bind:value={() => form.name, (name) => form.rename(name)}
    />
    <Field label={m.model_effort()}>
      <Select
        value={form.effort || 'auto'}
        options={['auto', ...efforts].map((value) => ({
          value,
          label: effortName(value),
        }))}
        aria-label={m.model_effort()}
        onValueChange={(value) => {
          form.effort = value === 'auto' ? '' : value
        }}
      />
    </Field>
    <Collapsible label={m.model_details()}>
      <PlainField
        label={m.model_window()}
        bind:value={form.window}
        placeholder={m.effort_auto()}
      />
      {#if provider?.supports_output_limit}
        <PlainField
          label={m.model_output()}
          bind:value={form.output}
          placeholder={m.effort_auto()}
        />
      {/if}
      <PlainField
        label={m.model_temperature()}
        bind:value={form.temperature}
      />
      <Field label={m.model_images()}>
        <Switch bind:checked={form.images} aria-label={m.model_images()} />
      </Field>
      {#if provider?.codex_fast_mode_supported}
        <Field label={m.model_speed()}>
          <Select
            value={form.fast || 'false'}
            options={[
              { value: 'false', label: m.model_speed_normal() },
              { value: 'true', label: m.model_speed_fast() },
              ...(provider.codex_ultrafast_models?.includes(form.model)
                ? [{ value: 'ultrafast', label: m.model_speed_fastest() }]
                : []),
            ]}
            aria-label={m.model_speed()}
            onValueChange={(value) => {
              form.fast = value
            }}
          />
        </Field>
      {/if}
      {#if (provider?.request_apis?.length ?? 0) > 1}
        <Field label={m.model_api()}>
          <Select
            value={form.api || 'auto'}
            options={apiOptions(provider?.request_apis, true)}
            aria-label={m.model_api()}
            onValueChange={(value) => {
              form.api = value === 'auto' ? '' : value
            }}
          />
        </Field>
      {/if}
      <PlainField
        label={m.model_headers()}
        bind:value={form.headers}
        code
      />
      <PlainField label={m.model_query()} bind:value={form.query} code />
      <PlainField label={m.model_body()} bind:value={form.body} code />
    </Collapsible>
  {/if}

  {#snippet footer()}
    <Button variant="ghost" onclick={onClose}>{m.ui_cancel()}</Button>
    <Button
      variant="primary"
      disabled={!form?.ready || saving}
      onclick={() => void save()}
    >
      {m.ui_save()}
    </Button>
  {/snippet}
</Dialog>
