<script lang="ts">
  import { changeServer, startServerSignIn } from '#lib/api/tools.js'
  import Field from '#lib/components/settings/field.svelte'
  import PlainField from '#lib/components/settings/plain-field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type {
    McpOAuthFlowPayload,
    McpPresetAction,
    McpPresetInfo,
  } from '#lib/types/mcp.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { serverState } from '#lib/utils/tool-state.js'

  import DetailHead from './detail-head.svelte'
  import RemoveButton from './remove-button.svelte'
  import ServerSignIn from './server-sign-in.svelte'

  interface Props {
    server: McpPresetInfo
  }

  let { server }: Props = $props()

  const host = getHost()
  let busy = $state(false)
  let typed = $state<Record<string, string>>({})
  let flow = $state.raw<McpOAuthFlowPayload>()

  const signsIn = $derived(server.auth === 'oauth')
  const filled = $derived(
    server.required_fields.every(
      ({ name, required, configured }) =>
        !required || configured || typed[name]?.trim(),
    ),
  )
  const values = $derived({
    name: server.name,
    ...Object.fromEntries(
      Object.entries(typed).filter(([, value]) => value.trim()),
    ),
  })
  const allowed = $derived(server.enabled_tools ?? ['*'])
  const everything = $derived(allowed.includes('*'))

  async function work(action: () => Promise<unknown>) {
    busy = true
    await attempt(action)
    busy = false
  }

  function run(action: McpPresetAction) {
    return work(async () => {
      host().takeServers(await changeServer(host().gateway, action, values))
      typed = {}
    })
  }

  function signIn() {
    return work(async () => {
      flow = await startServerSignIn(host().gateway, {
        ...values,
        ...(server.installed && { reset: true }),
      })
    })
  }

  function allow(tool: string, on: boolean) {
    const names = server.tool_names ?? []
    const before = everything ? names : allowed
    const after = on
      ? [...before, tool]
      : before.filter((name) => name !== tool)
    return changeServer(host().gateway, 'tools', {
      name: server.name,
      enabled_tools: after.length === names.length ? ['*'] : after,
    }).then((payload) => host().takeServers(payload))
  }
</script>

<DetailHead
  name={server.display_name}
  logo={server.logo_url}
  state={serverState(server)}
  problem={server.error}
  description={server.description}
  site={server.docs_url}
>
  {#snippet actions()}
    {#if !server.installed}
      <Button
        variant="primary"
        disabled={busy || !filled || !server.install_supported}
        onclick={() => void (signsIn ? signIn() : run('enable'))}
      >
        {busy
          ? m.tools_working()
          : signsIn
            ? m.tools_sign_in()
            : m.tools_add()}
      </Button>
    {:else}
      {#if server.status === 'authorization_required'}
        <Button
          variant="primary"
          disabled={busy}
          onclick={() => void signIn()}
        >
          {m.tools_sign_in()}
        </Button>
      {/if}
      <Button disabled={busy} onclick={() => void run('test')}>
        {busy ? m.tools_working() : m.tools_test()}
      </Button>
    {/if}
  {/snippet}
</DetailHead>

{#if server.note}<p class="note">{server.note}</p>{/if}

<div class="parts">
  {#if server.requires && !server.installed}
    <Section>
      <Field label={m.tools_needs()}>
        <span class="fact">{server.requires}</span>
      </Field>
    </Section>
  {/if}

  {#if server.required_fields.length > 0}
    <Section>
      {#each server.required_fields as field (field.name)}
        <PlainField
          label={field.label}
          type={field.secret ? 'password' : 'text'}
          placeholder={
            field.configured
              ? m.abilities_key_saved({ hint: '••••' })
              : field.placeholder
          }
          bind:value={
            () => typed[field.name] ?? '',
            (value) => {
              typed[field.name] = value
            }
          }
        />
      {/each}
      {#if server.installed && Object.keys(values).length > 1}
        <div class="save">
          <Button
            variant="primary"
            disabled={busy}
            onclick={() => void run('enable')}
          >
            {m.tools_save()}
          </Button>
        </div>
      {/if}
    </Section>
  {/if}

  {#if server.installed}
    {#if server.tool_names?.length}
      <Section title={m.tools_can()} note={m.tools_can_note()}>
        {#each server.tool_names as tool (tool)}
          <SwitchField
            label={tool}
            hint={server.tool_descriptions?.[tool]}
            value={everything || allowed.includes(tool)}
            onSave={(on) => allow(tool, on)}
          />
        {/each}
      </Section>
    {/if}
    <Section>
      {#if server.connection_summary}
        <Field label={m.tools_own_way()}>
          <span class="ui-fact fact">{server.connection_summary}</span>
        </Field>
      {/if}
      {#if server.transport !== 'stdio'}
        <SwitchField
          label={m.provider_proxy()}
          value={server.use_proxy === true}
          onSave={async (on) =>
            host().takeServers(
              await changeServer(host().gateway, 'proxy', {
                name: server.name,
                use_proxy: on,
              }),
            )
          }
        />
      {/if}
      <div class="acts">
        <Button disabled={busy} onclick={() => void run('reconnect')}>
          {m.tools_reconnect()}
        </Button>
        {#if signsIn}
          <Button disabled={busy} onclick={() => void run('sign_out')}>
            {m.tools_sign_out()}
          </Button>
        {/if}
        <RemoveButton
          name={server.display_name}
          disabled={busy}
          onRemove={() => void run('remove')}
        />
      </div>
    </Section>
  {/if}
</div>

<ServerSignIn
  {flow}
  name={server.display_name}
  onClose={() => {
    flow = undefined
  }}
/>

<style>
  .note {
    margin-block-start: 0.5rem;
    font-size: var(--text-sm);
    color: var(--ink-3);
  }

  .parts {
    margin-block-start: 1.25rem;
  }

  .fact {
    max-width: 20rem;
    font-size: var(--text-sm);
    overflow-wrap: anywhere;
    text-align: end;
    color: var(--ink-2);
  }

  .save,
  .acts {
    display: flex;
    gap: 0.5rem;
    padding-block: 0.75rem;
  }

  .save {
    justify-content: end;
  }
</style>
