<script lang="ts">
  import AppDetail from '#lib/components/tools/app-detail.svelte'
  import Directory from '#lib/components/tools/directory.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { CliAppInfo } from '#lib/types/apps.js'
  import type { DirectoryItem } from '#lib/types/directory.js'
  import { appState, matches } from '#lib/utils/tool-state.js'

  const host = getHost()
  const shelf = $derived(host().catalog.apps)
  const apps = $derived(shelf.current?.apps ?? [])

  let search = $state('')

  function itemOf(app: CliAppInfo): DirectoryItem {
    return {
      id: app.name,
      name: app.display_name,
      detail: app.description,
      logo: app.logo_url,
      state: appState(app),
    }
  }

  const found = $derived(
    apps.filter((app) =>
      matches(search, app.display_name, app.description, app.category),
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
  note={m.tools_apps_note()}
  {groups}
  bind:search
  loading={!shelf.current}
  has={(id) => apps.some(({ name }) => name === id)}
>
  {#snippet detail(id)}
    {const app = $derived(apps.find(({ name }) => name === id))}
    {#if app}<AppDetail {app} />{/if}
  {/snippet}
</Directory>
