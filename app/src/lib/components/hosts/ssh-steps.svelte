<script lang="ts">
  import FolderOpen from '@lucide/svelte/icons/folder-open'

  import PlainField from '#lib/components/settings/plain-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Collapsible from '#lib/components/ui/collapsible.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { profileOf } from '#lib/state/hosts.svelte.js'
  import type { Hosts } from '#lib/state/hosts.svelte.js'
  import type { HostDiscovery, SavedHost } from '#lib/types/hosts.js'
  import { codeOf, hostProblem } from '#lib/utils/host-problem.js'
  import { readAddress } from '#lib/utils/ssh-address.js'

  interface Props {
    hosts: Hosts
    /**
     * One that is saved already.
     */
    host?: SavedHost
    onDone: () => void
  }

  let { hosts, host, onDone }: Props = $props()

  const SHOWN = 6

  // svelte-ignore state_referenced_locally
  const before = host && profileOf(host)
  let form = $state({
    host: '',
    name: '',
    ssh_config: '',
    identity_file: '',
    config_path: '~/.nanobot/config.json',
    runtime_user: '',
    ...before,
    port: String(before?.port ?? ''),
  })
  let known = $state.raw<HostDiscovery['hosts']>([])
  let problem = $state('')
  let busy = $state(false)
  let filled = $state(false)

  const offered = $derived(
    known
      .filter((item) => item.host.includes(form.host))
      .filter((item) => item.host !== form.host)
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

  async function work(action: () => Promise<void>) {
    busy = true
    problem = ''
    try {
      await action()
    } catch (error) {
      problem = hostProblem(codeOf(error))
    }
    busy = false
  }

  /**
   * A whole command may have been pasted.
   */
  function takeCommand() {
    const { port, ...rest } = readAddress(form.host)
    filled ||= form.host.trim() !== rest.host
    Object.assign(form, rest, port && { port: String(port) })
  }

  function save(connect: boolean) {
    return work(async () => {
      takeCommand()
      const name = form.name.trim() || form.host
      const port = form.port ? Number(form.port) : null
      const saved = await hosts.api.save({ ...form, name, port }, host?.id)
      hosts.take(saved)
      onDone()
      if (connect) void hosts.go(saved.id, name)
    })
  }

  function pick(field: 'identity_file' | 'ssh_config') {
    return work(async () => {
      const { path } = await hosts.api.pickFile()
      if (path) form[field] = path
    })
  }
</script>

{#snippet chooser(field: 'identity_file' | 'ssh_config')}
  <Button
    variant="ghost"
    icon
    disabled={busy}
    aria-label={m.host_pick()}
    title={m.host_pick()}
    onclick={() => void pick(field)}
  >
    <FolderOpen size={16} aria-hidden="true" />
  </Button>
{/snippet}

<PlainField
  label={m.host_address()}
  hint={filled ? m.host_filled() : m.host_address_hint()}
  placeholder={m.host_address_place()}
  bind:value={form.host}
  onLeave={() => {
    if (form.host.trim()) void work(async () => takeCommand())
  }}
/>
{#if offered.length > 0 && !host}
  <div class="known" role="group" aria-label={m.host_from_ssh()}>
    <span>{m.host_from_ssh()}</span>
    {#each offered as item (item.ssh_config + item.host)}
      <Button
        size="sm"
        onclick={() => {
          form.host = item.host
          form.ssh_config = item.ssh_config
        }}
      >
        {item.host}
      </Button>
    {/each}
  </div>
{/if}
<PlainField label={m.host_name()} bind:value={form.name} />
<Collapsible label={m.host_options()} open={host !== undefined || filled}>
  <PlainField
    label={m.host_port()}
    type="number"
    placeholder={m.host_port_place()}
    bind:value={form.port}
  />
  <PlainField label={m.host_key()} bind:value={form.identity_file}>
    {#snippet tail()}{@render chooser('identity_file')}{/snippet}
  </PlainField>
  <PlainField label={m.host_ssh_config()} bind:value={form.ssh_config}>
    {#snippet tail()}{@render chooser('ssh_config')}{/snippet}
  </PlainField>
  <PlainField label={m.host_config()} bind:value={form.config_path} />
  <PlainField label={m.host_account()} bind:value={form.runtime_user} />
</Collapsible>
{#if problem}<p class="problem" role="alert">{problem}</p>{/if}

<div class="acts">
  {#if host}
    <Button
      variant="ghost"
      disabled={busy || !form.host.trim()}
      onclick={() => void save(false)}
    >
      {m.tools_save()}
    </Button>
  {/if}
  <Button
    variant="primary"
    disabled={busy || !form.host.trim()}
    onclick={() => void save(true)}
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
    gap: 0.5rem;
    justify-content: end;
    margin-block-start: 1.25rem;
  }
</style>
