<script lang="ts">
  import PlainField from '#lib/components/settings/plain-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Collapsible from '#lib/components/ui/collapsible.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Hosts } from '#lib/state/hosts.svelte.js'
  import type { HostDiscovery } from '#lib/types/hosts.js'
  import { codeOf, hostProblem } from '#lib/utils/host-problem.js'

  interface Props {
    hosts: Hosts
    onDone: () => void
  }

  let { hosts, onDone }: Props = $props()

  const SHOWN = 6

  let form = $state({
    host: '',
    name: '',
    port: '',
    ssh_config: '',
    identity_file: '',
    config_path: '~/.nanobot/config.json',
    runtime_user: '',
  })
  let known = $state.raw<HostDiscovery['hosts']>([])
  let problem = $state('')
  let busy = $state(false)

  const offered = $derived(
    known
      .filter(({ host }) => host.includes(form.host) && host !== form.host)
      .slice(0, SHOWN),
  )

  $effect(() => {
    hosts.api
      .discover()
      .then((found) => {
        known = found.hosts
      })
      // An address can always be typed.
      .catch(() => undefined)
  })

  async function connect() {
    busy = true
    problem = ''
    const name = form.name.trim() || form.host.trim()
    try {
      const saved = await hosts.api.save({
        ...form,
        name,
        port: form.port ? Number(form.port) : null,
      })
      hosts.take(saved)
      onDone()
      void hosts.go(saved.id, name)
    } catch (error) {
      problem = hostProblem(codeOf(error))
    }
    busy = false
  }
</script>

<PlainField
  label={m.host_address()}
  hint={m.host_address_hint()}
  placeholder={m.host_address_place()}
  bind:value={form.host}
/>
{#if offered.length > 0}
  <div class="known" role="group" aria-label={m.host_from_ssh()}>
    <span>{m.host_from_ssh()}</span>
    {#each offered as { host, ssh_config: config } (config + host)}
      <Button
        size="sm"
        onclick={() => {
          form.host = host
          form.ssh_config = config
        }}
      >
        {host}
      </Button>
    {/each}
  </div>
{/if}
<PlainField label={m.host_name()} bind:value={form.name} />
<Collapsible label={m.host_options()}>
  <PlainField
    label={m.host_port()}
    type="number"
    placeholder={m.host_port_place()}
    bind:value={form.port}
  />
  <PlainField label={m.host_key()} bind:value={form.identity_file} />
  <PlainField label={m.host_ssh_config()} bind:value={form.ssh_config} />
  <PlainField label={m.host_config()} bind:value={form.config_path} />
  <PlainField label={m.host_account()} bind:value={form.runtime_user} />
</Collapsible>
{#if problem}<p class="problem" role="alert">{problem}</p>{/if}

<div class="acts">
  <Button
    variant="primary"
    disabled={busy || !form.host.trim()}
    onclick={() => void connect()}
  >
    {m.host_connect()}
  </Button>
</div>

<style>
  .known {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
    align-items: center;
    padding-block: 0.25rem 0.5rem;
    font-size: var(--text-sm);
    color: var(--ink-3);
  }

  .problem {
    margin-block-start: 0.75rem;
    font-size: var(--text-sm);
    color: var(--danger);
  }

  .acts {
    display: flex;
    justify-content: end;
    margin-block-start: 1.25rem;
  }
</style>
