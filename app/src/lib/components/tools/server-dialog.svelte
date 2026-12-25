<script lang="ts">
  import { changeServer } from '#lib/api/tools.js'
  import Field from '#lib/components/settings/field.svelte'
  import PlainField from '#lib/components/settings/plain-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Collapsible from '#lib/components/ui/collapsible.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Select from '#lib/components/ui/select.svelte'
  import Switch from '#lib/components/ui/switch.svelte'
  import ToggleGroup from '#lib/components/ui/toggle-group.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { fromJsonText } from '#lib/utils/json-text.js'

  interface Props {
    open: boolean
    onClose: () => void
  }

  let { open, onClose }: Props = $props()

  const FRESH = {
    name: '',
    command: '',
    args: '',
    env: '',
    cwd: '',
    url: '',
    headers: '',
    transport: '',
    timeout: '',
    config: '',
  }

  const host = getHost()
  let way = $state('local')
  let form = $state({ ...FRESH })
  let signsIn = $state(false)
  let busy = $state(false)

  const ready = $derived(
    way === 'paste'
      ? form.config.trim() !== ''
      : Boolean(
          form.name.trim() &&
          (way === 'local' ? form.command : form.url).trim(),
        ),
  )

  function linesOf(text: string): string[] {
    return text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  }

  function local() {
    return {
      transport: 'stdio',
      command: form.command,
      args: linesOf(form.args),
      env: Object.fromEntries(
        linesOf(form.env).map((line) => {
          const at = line.indexOf('=')
          return [line.slice(0, at).trim(), line.slice(at + 1).trim()]
        }),
      ),
      cwd: form.cwd,
    }
  }

  function remote() {
    return {
      url: form.url,
      ...(form.transport && { transport: form.transport }),
      headers: fromJsonText(form.headers),
      ...(signsIn && { auth: 'oauth' }),
    }
  }

  function ask() {
    const { gateway } = host()
    if (way === 'paste') {
      return changeServer(gateway, 'import', { config: form.config })
    }
    return changeServer(gateway, 'custom', {
      name: form.name.trim(),
      ...(way === 'local' ? local() : remote()),
      ...(form.timeout && { tool_timeout: Number(form.timeout) }),
    })
  }

  async function save() {
    busy = true
    const saved = await attempt(async () => host().takeServers(await ask()))
    busy = false
    if (!saved) return
    form = { ...FRESH }
    onClose()
  }
</script>

<Dialog
  {open}
  title={m.tools_own()}
  description={m.tools_own_note()}
  size="lg"
  onOpenChange={(next) => {
    if (!next) onClose()
  }}
>
  <Field label={m.tools_own_way()}>
    <ToggleGroup
      bind:value={way}
      options={[
        { value: 'local', label: m.tools_own_local() },
        { value: 'remote', label: m.tools_own_remote() },
        { value: 'paste', label: m.tools_own_paste() },
      ]}
      aria-label={m.tools_own_way()}
    />
  </Field>
  {#if way === 'paste'}
    <PlainField
      label={m.tools_own_paste()}
      hint={m.tools_own_paste_note()}
      placeholder={'{ "mcpServers": { … } }'}
      bind:value={form.config}
      code
    />
  {:else}
    <PlainField label={m.model_name()} bind:value={form.name} />
    {#if way === 'local'}
      <PlainField
        label={m.tools_own_command()}
        placeholder="npx"
        bind:value={form.command}
      />
      <PlainField
        label={m.tools_own_args()}
        placeholder={m.field_one_per_line()}
        bind:value={form.args}
        code
      />
    {:else}
      <PlainField
        label={m.provider_url()}
        type="url"
        placeholder="https://"
        bind:value={form.url}
      />
      <Field label={m.tools_own_auth()}>
        <Switch bind:checked={signsIn} aria-label={m.tools_own_auth()} />
      </Field>
    {/if}
    <Collapsible label={m.model_details()}>
      {#if way === 'local'}
        <PlainField
          label={m.tools_own_env()}
          placeholder="NAME=value"
          bind:value={form.env}
          code
        />
        <PlainField label={m.tools_own_folder()} bind:value={form.cwd} />
      {:else}
        <PlainField
          label={m.model_headers()}
          placeholder={'{ }'}
          bind:value={form.headers}
          code
        />
        <Field label={m.tools_own_transport()}>
          <Select
            bind:value={form.transport}
            options={[
              { value: '', label: m.effort_auto() },
              { value: 'streamableHttp', label: 'Streamable HTTP' },
              { value: 'sse', label: 'SSE' },
            ]}
            aria-label={m.tools_own_transport()}
          />
        </Field>
      {/if}
      <PlainField
        label={m.tools_own_timeout()}
        placeholder={m.field_seconds()}
        bind:value={form.timeout}
      />
    </Collapsible>
  {/if}

  {#snippet footer()}
    <Button variant="ghost" onclick={onClose}>{m.ui_cancel()}</Button>
    <Button
      variant="primary"
      disabled={!ready || busy}
      onclick={() => void save()}
    >
      {busy ? m.tools_working() : m.tools_add()}
    </Button>
  {/snippet}
</Dialog>
