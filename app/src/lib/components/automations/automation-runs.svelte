<script lang="ts">
  import { fetchRunResult } from '#lib/api/automations.js'
  import Markdown from '#lib/components/markdown/markdown.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { SessionAutomationJob } from '#lib/types/automations.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { messageOf } from '#lib/utils/guard.js'
  import { fold } from '#lib/utils/motion.js'
  import { fullTime } from '#lib/utils/time.js'

  interface Props {
    job: SessionAutomationJob
  }

  let { job }: Props = $props()

  const host = getHost()
  const runs = $derived(
    (job.state.run_history ?? []).toSorted(
      (a, b) => b.run_at_ms - a.run_at_ms,
    ),
  )
  let open = $state<number>()

  const OUTCOMES: Record<string, () => string> = {
    error: m.auto_failed,
    skipped: m.auto_skipped,
  }

  type Run = (typeof runs)[number]

  function lengthOf({ duration_ms: ms, status }: Run): string {
    return OUTCOMES[status]?.() ?? (ms ? formatDuration(ms) : '')
  }

  function toggle(at: number) {
    open = open === at ? undefined : at
  }
</script>

{#if runs.length > 0}
  <div class="runs">
    <h3>{m.auto_history()}</h3>
    {#each runs as run (run.run_at_ms)}
      <button
        type="button"
        aria-expanded={open === run.run_at_ms}
        data-status={run.status}
        onclick={() => toggle(run.run_at_ms)}
      >
        <span>{fullTime(run.run_at_ms)}</span>
        <span class="ui-fact">{lengthOf(run)}</span>
      </button>
      {#if open === run.run_at_ms}
        <div class="result" transition:fold>
          {#if run.error}
            <p class="error">{run.error}</p>
          {:else}
            {#await
              fetchRunResult(
                host().gateway.http,
                job,
                run.run_at_ms,
              ) then text
            }
              {#if text}
                <Markdown {text} />
              {:else}
                <p class="none">{m.auto_no_result()}</p>
              {/if}
            {:catch error}
              <p class="error">{messageOf(error)}</p>
            {/await}
          {/if}
        </div>
      {/if}
    {/each}
  </div>
{/if}

<style>
  @layer components {
    h3 {
      margin-block-end: 0.125rem;
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-3);
    }

    .runs {
      max-height: 26rem;
      overflow-y: auto;
    }

    button {
      display: flex;
      gap: 1rem;
      justify-content: space-between;
      align-items: center;
      width: calc(100% + 1rem);
      min-height: var(--row);
      margin-inline: -0.5rem;
      padding-inline: 0.5rem;
      border-radius: var(--radius-md);
      font-size: var(--text-sm);
      color: var(--ink-2);

      &:hover,
      &[aria-expanded='true'] {
        color: var(--ink);
        background: var(--hover);
      }

      &[data-status='error'] .ui-fact {
        color: var(--danger);
      }
    }

    .result {
      --margin: 0rem;
      padding-block: 0.5rem 1rem;
    }

    .none,
    .error {
      font-size: var(--text-sm);
      overflow-wrap: anywhere;
      color: var(--ink-3);
    }

    .error {
      color: var(--danger);
    }
  }
</style>
