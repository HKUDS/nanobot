<script lang="ts">
  import Plus from '@lucide/svelte/icons/plus'

  import Directory from '#lib/components/tools/directory.svelte'
  import ServerDetail from '#lib/components/tools/server-detail.svelte'
  import ServerDialog from '#lib/components/tools/server-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Tooltip from '#lib/components/ui/tooltip.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { DirectoryItem } from '#lib/types/directory.js'
  import type { McpPresetInfo } from '#lib/types/mcp.js'
  import { matches, serverState } from '#lib/utils/tool-state.js'

  const host = getHost()
  const shelf = $derived(host().catalog.servers)
  const servers = $derived(shelf.current?.presets ?? [])

  let search = $state('')
  let adding = $state(false)

  function itemOf(server: McpPresetInfo): DirectoryItem {
    const broken =
      server.installed &&
      (server.runtime_status === 'failed' || Boolean(server.error))
    return {
      id: server.name,
      name: server.display_name,
      detail: server.description,
      logo: server.logo_url,
      state: serverState(server),
      tone: broken ? 'danger' : undefined,
    }
  }

  const found = $derived(
    servers.filter((server) =>
      matches(
        search,
        server.display_name,
        server.description,
        server.category,
      ),
    ),
  )
  const groups = $derived([
    {
      id: 'added',
      title: m.tools_added(),
      items: found.filter(({ installed }) => installed).map(itemOf),
    },
    {
      id: 'all',
      title: m.tools_all(),
      items: found.filter(({ installed }) => !installed).map(itemOf),
    },
  ])
</script>

<Directory
  note={m.tools_servers_note()}
  {groups}
  bind:search
  loading={!shelf.current}
  has={(id) => servers.some(({ name }) => name === id)}
>
  {#snippet tools()}
    <Tooltip text={m.tools_own()}>
      {#snippet children(props)}
        <Button
          {...props}
          icon
          aria-label={m.tools_own()}
          onclick={() => {
            adding = true
          }}
        >
          <Plus size={16} aria-hidden="true" />
        </Button>
      {/snippet}
    </Tooltip>
  {/snippet}
  {#snippet detail(id)}
    {const server = $derived(servers.find(({ name }) => name === id))}
    {#if server}<ServerDetail {server} />{/if}
  {/snippet}
</Directory>

<ServerDialog
  open={adding}
  onClose={() => {
    adding = false
  }}
/>
