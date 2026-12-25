<script lang="ts">
  import { changeServer } from '#lib/api/tools.js'
  import Directory from '#lib/components/tools/directory.svelte'
  import PluginDetail from '#lib/components/tools/plugin-detail.svelte'
  import ServerDetail from '#lib/components/tools/server-detail.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { getToolSearch } from '#lib/state/tool-search.svelte.js'
  import type { DirectoryItem } from '#lib/types/directory.js'
  import type { McpPresetInfo } from '#lib/types/mcp.js'
  import { bySubject } from '#lib/utils/tool-groups.js'
  import { isPlugin, serverState } from '#lib/utils/tool-state.js'
  import { hasWords } from '#lib/utils/words.js'

  const host = getHost()
  const search = getToolSearch()
  const shelf = $derived(host().catalog.servers)
  const servers = $derived(shelf.current?.presets ?? [])

  /**
   * Nothing has to be asked before it can be used.
   */
  function isReady(server: McpPresetInfo): boolean {
    const { installed, install_supported: supported, auth } = server
    if (installed || !supported || auth === 'oauth') return false
    return server.required_fields.every(({ required }) => !required)
  }

  function isBroken(server: McpPresetInfo): boolean {
    if (!server.installed) return false
    return server.runtime_status === 'failed' || Boolean(server.error)
  }

  async function add(name: string) {
    host().takeServers(
      await changeServer(host().gateway, 'enable', { name }),
    )
  }

  function itemOf(server: McpPresetInfo): DirectoryItem {
    return {
      id: server.name,
      name: server.display_name,
      detail: server.description,
      logo: server.logo_url,
      state: serverState(server),
      tone: isBroken(server) ? 'danger' : undefined,
      onAdd: isReady(server) ? () => add(server.name) : undefined,
    }
  }

  const found = $derived(
    servers.filter((server) =>
      hasWords(search.text, [
        server.display_name,
        server.description,
        server.category,
      ]),
    ),
  )
  const groups = $derived([
    {
      id: 'added',
      title: m.tools_added(),
      items: found
        .filter((server) => server.installed && !isPlugin(server))
        .map(itemOf),
    },
    {
      id: 'plugins',
      title: m.tools_plugins(),
      items: found.filter(isPlugin).map(itemOf),
    },
    ...bySubject(
      found
        .filter(({ installed }) => !installed)
        .map((server) => ({
          category: server.category,
          item: itemOf(server),
        })),
    ),
  ])
</script>

<Directory
  note={m.tools_servers_note()}
  {groups}
  loading={!shelf.current}
  nameOf={(id) => servers.find(({ name }) => name === id)?.display_name}
>
  {#snippet detail(id)}
    {const server = $derived(servers.find(({ name }) => name === id))}
    {#if server && isPlugin(server)}
      <PluginDetail plugin={server} />
    {:else if server}
      <ServerDetail {server} />
    {/if}
  {/snippet}
</Directory>
