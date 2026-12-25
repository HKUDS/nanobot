<script lang="ts">
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { fold } from '#lib/utils/motion.js'
  import type { Occasion } from '#lib/utils/run-calendar.js'
  import { clockTime } from '#lib/utils/time.js'

  import RunResult from './run-result.svelte'

  interface Props {
    title: string
    occasions: readonly Occasion[]
    onClose: () => void
  }

  let { title, occasions, onClose }: Props = $props()

  let open = $state<string>()

  const OUTCOMES: Record<string, () => string> = {
    ok: m.auto_done,
    error: m.auto_failed_run,
    skipped: m.auto_skipped,
  }

  function outcomeOf({
    duration_ms: ms,
    status,
  }: NonNullable<Occasion['run']>): string {
    if (ms && status === 'ok') return formatDuration(ms)
    return OUTCOMES[status]?.() ?? status
  }
</script>

<!-- What one day held, or will. -->
<section class="ui-part">
  <header>
    <h2>{title}</h2>
    <Button size="sm" variant="ghost" onclick={onClose}>
      {m.auto_all_days()}
    </Button>
  </header>
  {#each occasions as occasion (occasion.id)}
    <button
      type="button"
      class="run ui-margin"
      aria-expanded={open === occasion.id}
      data-status={occasion.run?.status}
      onclick={() => {
        open = open === occasion.id ? undefined : occasion.id
      }}
    >
      <span class="ui-fact">{clockTime(occasion.at)}</span>
      <span class="ui-item-label">{occasion.job.name}</span>
      <span class="outcome">
        {occasion.run ? outcomeOf(occasion.run) : m.auto_planned()}
      </span>
    </button>
    {#if open === occasion.id}
      <div class="result" transition:fold>
        {#if occasion.run}
          <RunResult job={occasion.job} run={occasion.run} />
        {:else}
          <p class="message">{occasion.job.payload.message}</p>
        {/if}
      </div>
    {/if}
  {:else}
    <p class="none">{m.auto_day_none()}</p>
  {/each}
</section>

<style>
  @layer components {
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding-inline-start: var(--margin);
    }

    h2 {
      font-size: var(--text-sm);
      font-weight: 500;
      color: var(--ink-3);
    }

    .run {
      grid-template-columns: var(--margin) minmax(0, 1fr) auto;
      align-items: baseline;
      width: 100%;
      padding: 0.5rem 0.625rem 0.5rem 0;
      border-radius: var(--radius-md);
      text-align: start;

      &:hover {
        background: var(--hover);
      }

      &[data-status='error'] .outcome {
        color: var(--danger);
      }
    }

    .outcome {
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    .result,
    .none {
      padding-inline: var(--margin) 0.625rem;
    }

    .message {
      padding-block: 0.25rem 1rem;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      color: var(--ink-2);
    }

    .none {
      color: var(--ink-3);
    }
  }
</style>
