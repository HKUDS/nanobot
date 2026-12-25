<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { minutes, seconds } from '#lib/state/clock.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { SessionAutomationJob } from '#lib/types/automations.js'
  import { timetable } from '#lib/utils/automations.js'
  import { glide, soft } from '#lib/utils/motion.js'

  import AutomationDialog from './automation-dialog.svelte'
  import AutomationRow from './automation-row.svelte'

  interface Props {
    jobs: readonly SessionAutomationJob[]
    here?: boolean
  }

  let { jobs, here = false }: Props = $props()

  const host = getHost()
  const groups = $derived(timetable(jobs, minutes.now))

  const running = $derived(jobs.some(({ state }) => state.pending))

  let open = $state<string>()
  let editing = $state.raw<SessionAutomationJob>()

  /**
   * They run while one looks, and nothing says so.
   */
  $effect(() => {
    void (running ? seconds : minutes).now
    void host().automations.load()
  })
</script>

<div class="groups" {@attach glide}>
  {#each groups as { id: group, title, jobs: listed } (group)}
    <section class="ui-part" transition:soft {@attach glide}>
      <h2>{title}</h2>
      {#each listed as job (job.id)}
        <AutomationRow
          {job}
          {here}
          open={open === job.id}
          onToggle={() => {
            open = open === job.id ? undefined : job.id
          }}
          onEdit={() => {
            editing = job
          }}
        />
      {/each}
    </section>
  {:else}
    {#if host().automations.known}
      <div class="none ui-part" transition:soft>
        <p>{m.auto_none()}</p>
        <p class="hint">{m.auto_none_hint()}</p>
      </div>
    {/if}
  {/each}
</div>

{#if editing}
  {#key editing.id}
    <AutomationDialog
      job={editing}
      onClose={() => {
        editing = undefined
      }}
    />
  {/key}
{/if}

<style>
  @layer components {
    section + :global(section) {
      margin-block-start: 1.75rem;
    }

    h2 {
      padding: 0 0 0.25rem var(--margin);
      font-size: var(--text-sm);
      font-weight: 500;
      color: var(--ink-3);
    }

    .none {
      padding: 2rem 0 0 var(--margin);
    }

    .hint {
      color: var(--ink-3);
    }
  }
</style>
