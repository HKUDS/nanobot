<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import Plus from '@lucide/svelte/icons/plus'

  import Timetable from '#lib/components/automations/timetable.svelte'
  import Page from '#lib/components/shell/page.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import SearchField from '#lib/components/ui/search-field.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { matches } from '#lib/utils/tool-state.js'

  /**
   * Fewer are seen at a glance.
   */
  const MANY = 8

  const host = getHost()
  let search = $state('')

  const jobs = $derived(host().automations.jobs)
  const found = $derived(
    jobs.filter(({ name, payload, origin }) =>
      matches(search, name, payload.message, origin?.title),
    ),
  )
</script>

{#snippet find()}
  <SearchField bind:value={search} label={m.auto_find()} />
{/snippet}

<Page
  title={m.nav_automations()}
  heading={jobs.length > MANY ? find : undefined}
>
  {#snippet tools()}
    <Button onclick={() => void goto(`${resolve('/(app)')}?automation`)}>
      <Plus size={16} aria-hidden="true" />
      {m.auto_new()}
    </Button>
  {/snippet}
  <Timetable jobs={found} />
</Page>
