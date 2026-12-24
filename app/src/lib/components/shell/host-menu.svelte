<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down'
  import CircleArrowUp from '@lucide/svelte/icons/circle-arrow-up'
  import LogOut from '@lucide/svelte/icons/log-out'
  import MonitorSmartphone from '@lucide/svelte/icons/monitor-smartphone'
  import RotateCw from '@lucide/svelte/icons/rotate-cw'

  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDoor, getHost } from '#lib/state/host.svelte.js'
  import type { MenuEntry } from '#lib/types/ui.js'

  const host = getHost()
  const door = getDoor()

  const busy = $derived(
    host().topics.active.some(({ state }) => state === 'running'),
  )
  const name = $derived(host().workspaces?.host?.name ?? m.app_name())
  const version = $derived(host().settings?.version?.current)

  const items = $derived<readonly MenuEntry[]>([
    {
      type: 'label',
      id: 'name',
      label: version ? `${name} · ${version}` : name,
    },
    ...(host().updates.news
      ? [
          {
            id: 'update',
            label: m.about_available({
              version: host().updates.available ?? '',
            }),
            icon: CircleArrowUp,
            onSelect: () => void host().updates.begin(),
          },
        ]
      : []),
    {
      id: 'hosts',
      label: m.nav_hosts(),
      icon: MonitorSmartphone,
      onSelect: () => void goto(resolve('/(app)/settings/hosts')),
    },
    {
      id: 'reload',
      label: m.nav_reconnect(),
      icon: RotateCw,
      disabled: host().online,
      onSelect: () => host().gateway.reconnect(),
    },
    {
      id: 'out',
      label: m.nav_sign_out(),
      icon: LogOut,
      onSelect: () => door.signOut(),
    },
  ])
</script>

<DropdownMenu {items} align="start">
  {#snippet trigger(props)}
    <button {...props} type="button" class="host">
      <NanobotMark
        size={18}
        activity={busy ? 'working' : 'idle'}
        label={busy ? m.topic_state_running() : undefined}
      />
      <span class="name">{name}</span>
      {#if host().updates.news}<span class="news"></span>{/if}
      <ChevronsUpDown size={12} aria-hidden="true" />
    </button>
  {/snippet}
</DropdownMenu>

<style>
  @layer components {
    .host {
      display: flex;
      align-items: center;
      gap: 0.625rem;
      min-width: 0;
      height: var(--control-md);
      padding-inline: 0.625rem 0.5rem;
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      font-weight: 600;
      cursor: default;

      &:is(:hover, [data-state='open']) {
        background: var(--hover);
      }

      & > :global(.lucide) {
        color: var(--ink-3);
      }
    }

    .news {
      width: 0.375rem;
      height: 0.375rem;
      border-radius: 50%;
      background: var(--ink);
    }

    .name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }
</style>
