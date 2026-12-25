<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import Plus from '@lucide/svelte/icons/plus'

  import DayRuns from '#lib/components/automations/day-runs.svelte'
  import RunMonth from '#lib/components/automations/run-month.svelte'
  import Timetable from '#lib/components/automations/timetable.svelte'
  import Page from '#lib/components/shell/page.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import SearchField from '#lib/components/ui/search-field.svelte'
  import Swap from '#lib/components/ui/swap.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { nextRun } from '#lib/utils/automations.js'
  import type { Occasion } from '#lib/utils/run-calendar.js'
  import { dateName } from '#lib/utils/time.js'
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

  /**
   * Something has run or will, so there is a month to show.
   */
  const timed = $derived(
    jobs.some(
      (job) =>
        !job.protected &&
        (nextRun(job) > 0 || job.state.run_history?.length),
    ),
  )

  /**
   * The day chosen in the month, and what it holds.
   */
  let day = $state.raw<{ at: number; occasions: Occasion[] }>()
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
  {#if timed}
    <RunMonth
      jobs={found}
      day={day?.at}
      onDay={(at, occasions) => {
        day = at === undefined ? undefined : { at, occasions }
      }}
    />
  {/if}
  <Swap of={day?.at}>
    {#if day}
      <DayRuns
        title={dateName(day.at)}
        occasions={day.occasions}
        onClose={() => (day = undefined)}
      />
    {:else}
      <Timetable jobs={found} />
    {/if}
  </Swap>
</Page>
