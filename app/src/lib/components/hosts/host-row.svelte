<script lang="ts">
  import Pencil from '@lucide/svelte/icons/pencil'
  import Trash from '@lucide/svelte/icons/trash-2'
  import Unplug from '@lucide/svelte/icons/unplug'

  import Entry from '#lib/components/settings/entry.svelte'
  import PlainField from '#lib/components/settings/plain-field.svelte'
  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Hosts } from '#lib/state/hosts.svelte.js'
  import type { HostDirectory, SavedHost } from '#lib/types/hosts.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { hostProblem } from '#lib/utils/host-problem.js'
  import { fullTime } from '#lib/utils/time.js'

  interface Props {
    hosts: Hosts
    host: SavedHost
  }

  let { hosts, host }: Props = $props()

  let asking = $state<'rename' | 'disconnect' | 'forget'>()
  let name = $state('')

  /**
   * Not being connected is no problem.
   */
  const problem = $derived(
    host.connection_error && host.connection_error !== 'disconnected'
      ? hostProblem(host.connection_error)
      : undefined,
  )
  const until = $derived(
    host.authorized_until &&
      m.host_pair_authorized({
        date: fullTime(host.authorized_until * 1000),
      }),
  )
  const detail = $derived(
    [problem ?? host.host, until].filter(Boolean).join(' · '),
  )
  const items = $derived<MenuEntry[]>([
    {
      id: 'rename',
      label: m.host_rename(),
      icon: Pencil,
      onSelect: () => {
        ;({ name } = host)
        asking = 'rename'
      },
    },
    {
      id: 'disconnect',
      label: m.host_disconnect(),
      icon: Unplug,
      disabled: !host.connected,
      onSelect: () => {
        asking = 'disconnect'
      },
    },
    {
      id: 'forget',
      label: m.host_forget(),
      icon: Trash,
      tone: 'danger',
      onSelect: () => {
        asking = 'forget'
      },
    },
  ])

  function change(action: () => Promise<HostDirectory>) {
    asking = undefined
    void attempt(async () => hosts.take(await action()))
  }

  function closeUnless(open: boolean) {
    if (!open) asking = undefined
  }
</script>

<Entry title={host.name} {detail} {items}>
  {#snippet mark()}
    <span
      class="light"
      data-on={host.connected || undefined}
      data-problem={problem ? '' : undefined}
    ></span>
  {/snippet}
  {#snippet tail()}
    {#if host.connected}<span>{m.host_connected()}</span>{/if}
    <Button size="sm" onclick={() => void hosts.go(host.id, host.name)}>
      {host.connected ? m.host_open() : m.host_connect()}
    </Button>
  {/snippet}
</Entry>

<Dialog
  open={asking === 'rename'}
  title={m.host_rename()}
  onOpenChange={closeUnless}
>
  <PlainField label={m.model_name()} bind:value={name} />
  {#snippet footer()}
    <Button variant="ghost" onclick={() => closeUnless(false)}>
      {m.ui_cancel()}
    </Button>
    <Button
      variant="primary"
      disabled={!name.trim()}
      onclick={() => change(() => hosts.api.rename(host.id, name))}
    >
      {m.tools_save()}
    </Button>
  {/snippet}
</Dialog>

<AlertDialog
  open={asking === 'disconnect'}
  title={m.host_disconnect_title({ name: host.name })}
  description={m.host_disconnect_text().split('\n\n')[0]}
  confirmLabel={m.host_disconnect()}
  onOpenChange={closeUnless}
  onConfirm={() => change(() => hosts.api.disconnect(host.id))}
/>

<AlertDialog
  open={asking === 'forget'}
  title={m.host_forget_title({ name: host.name })}
  description={
    host.revoke_command
      ? `${m.host_pair_revoke()} ${host.revoke_command}`
      : m.host_forget_text()
  }
  confirmLabel={m.host_forget()}
  tone="danger"
  onOpenChange={closeUnless}
  onConfirm={() => change(() => hosts.api.remove(host.id))}
/>

<style>
  .light {
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    box-shadow: inset 0 0 0 1.5px var(--ink-3);

    &[data-on] {
      background: var(--success);
      box-shadow: none;
    }

    &[data-problem] {
      background: var(--danger);
      box-shadow: none;
    }
  }
</style>
