<script lang="ts">
  import { afterNavigate, goto } from '$app/navigation'
  import { page } from '$app/state'
  import MonitorSmartphone from '@lucide/svelte/icons/monitor-smartphone'
  import Plus from '@lucide/svelte/icons/plus'

  import HostDialog from '#lib/components/hosts/host-dialog.svelte'
  import HostRow from '#lib/components/hosts/host-row.svelte'
  import ReachDialog from '#lib/components/hosts/reach-dialog.svelte'
  import Entry from '#lib/components/settings/entry.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { minutes } from '#lib/state/clock.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { takeReturned } from '#lib/utils/pairing.js'

  const host = getHost()
  const hosts = $derived(host().hosts)
  const directory = $derived(hosts.shelf.current)

  let adding = $state(false)
  let returned = $state<string>()

  $effect(() => {
    void minutes.now
    void hosts.shelf.load()
  })

  /**
   * A computer that was asked to let this one in sends the user back here.
   */
  afterNavigate(() => {
    returned = takeReturned(page.url)
    if (!returned) return
    adding = true
    void goto(page.url.pathname, { replace: true, reset: false })
  })
</script>

{#if directory && !directory.available}
  <p class="quiet">{m.host_unavailable()}</p>
{:else if directory}
  <Section
    title={m.host_saved()}
    icon={MonitorSmartphone}
    note={m.host_saved_note()}
  >
    {#snippet tools()}
      <Button
        onclick={() => {
          adding = true
        }}
      >
        <Plus size={16} aria-hidden="true" />
        {m.tools_add()}
      </Button>
    {/snippet}
    <Entry
      title={directory.machine_name ?? m.host_local()}
      detail={m.host_local()}
    >
      {#snippet tail()}{m.host_current()}{/snippet}
    </Entry>
    {#each hosts.groups as ways (ways[0]?.id)}
      {#each ways as way, index (way.id)}
        <HostRow {hosts} host={way} another={index > 0} />
      {/each}
    {/each}
  </Section>
{/if}

{#if adding}
  <HostDialog
    open
    {hosts}
    {returned}
    onClose={() => {
      adding = false
      returned = undefined
    }}
  />
{/if}
{#if hosts.editing}
  <HostDialog
    open
    {hosts}
    host={hosts.editing}
    onClose={() => {
      hosts.editing = undefined
    }}
  />
{/if}
<ReachDialog {hosts} />

<style>
  .quiet {
    color: var(--ink-3);
  }
</style>
