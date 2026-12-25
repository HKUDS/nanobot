<script lang="ts">
  import AppDetail from '#lib/components/tools/app-detail.svelte'
  import Directory from '#lib/components/tools/directory.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { getToolSearch } from '#lib/state/tool-search.svelte.js'
  import type { CliAppInfo } from '#lib/types/apps.js'
  import type { DirectoryItem } from '#lib/types/directory.js'
  import { bySubject } from '#lib/utils/tool-groups.js'
  import { appState } from '#lib/utils/tool-state.js'
  import { hasWords } from '#lib/utils/words.js'

  const host = getHost()
  const search = getToolSearch()
  const shelf = $derived(host().catalog.apps)
  const apps = $derived(shelf.current?.apps ?? [])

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
      hasWords(search.text, [
        app.display_name,
        app.description,
        app.category,
      ]),
    ),
  )
  const groups = $derived([
    {
      id: 'added',
      title: m.tools_added(),
      items: found.filter(({ installed }) => installed).map(itemOf),
    },
    ...bySubject(
      found
        .filter(({ installed }) => !installed)
        .map((app) => ({ category: app.category, item: itemOf(app) })),
    ),
  ])
</script>

<Directory
  note={m.tools_apps_note()}
  {groups}
  loading={!shelf.current}
  nameOf={(id) => apps.find(({ name }) => name === id)?.display_name}
>
  {#snippet detail(id)}
    {const app = $derived(apps.find(({ name }) => name === id))}
    {#if app}<AppDetail {app} />{/if}
  {/snippet}
</Directory>
