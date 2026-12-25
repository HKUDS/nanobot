<script lang="ts">
  import { goto } from '$app/navigation'

  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { SessionAutomationJob } from '#lib/types/automations.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { nextRun } from '#lib/utils/automations.js'
  import { topicLink } from '#lib/utils/links.js'
  import { soft, spread } from '#lib/utils/motion.js'
  import { describeSchedule } from '#lib/utils/schedule.js'
  import { clockTime, shortDate, startOfDay } from '#lib/utils/time.js'

  import AutomationRuns from './automation-runs.svelte'

  interface Props {
    job: SessionAutomationJob
    open: boolean
    /**
     * Its topic is already on screen.
     */
    here?: boolean
    onToggle: () => void
    onEdit: () => void
  }

  let { job, open, here = false, onToggle, onEdit }: Props = $props()

  const DAY = 86_400_000
  const host = getHost()
  let asking = $state(false)

  const called = $derived(job.schedule.kind === 'local')
  const running = $derived(job.state.pending === true)
  const failed = $derived(job.state.last_status === 'error')
  const next = $derived(job.enabled ? nextRun(job) : 0)

  /**
   * A time says enough for today and tomorrow, which have a heading.
   */
  const fact = $derived.by(() => {
    if (!next) return ''
    const soon = next < startOfDay(Date.now()) + 2 * DAY
    return soon ? clockTime(next) : shortDate(next)
  })
  const topic = $derived(
    here || !job.origin?.chat_id
      ? undefined
      : host().topics.byChat.get(job.origin.chat_id),
  )
  const detail = $derived(
    [describeSchedule(job.schedule), topic?.title]
      .filter(Boolean)
      .join(' · '),
  )

  function act(action: 'enable' | 'disable' | 'delete' | 'run') {
    void attempt(() => host().automations.act(action, job.id))
  }
</script>

<article class="automation" transition:soft data-open={open || undefined}>
  <button
    type="button"
    class="head ui-margin"
    aria-expanded={open}
    data-off={!job.enabled || undefined}
    onclick={onToggle}
  >
    <span class="ui-fact">{fact}</span>
    <span class="text">
      <span class="name">{job.name}</span>
      <span class="detail">{detail}</span>
    </span>
    {#if running}
      <span class="state running" transition:spread>
        {m.auto_running()}
      </span>
    {:else if failed}
      <span class="state failed" transition:spread>{m.auto_failed()}</span>
    {/if}
  </button>

  <div class="ui-reveal" data-open={open || undefined} inert={!open}>
    <div>
      {#if open}
        <div class="body">
          {#if job.payload.message}
            <p class="message">{job.payload.message}</p>
          {/if}
          {#if job.trigger}
            <p class="command">
              <span>{m.auto_command()}</span>
              <code>{job.trigger.command}</code>
              <CopyButton text={job.trigger.command} />
            </p>
          {/if}
          {#if job.state.last_error}
            <p class="error">{job.state.last_error}</p>
          {/if}
          {#if !job.protected}
            <div class="acts">
              {#if !called}
                <Button
                  size="sm"
                  disabled={running || !job.enabled}
                  onclick={() => act('run')}
                >
                  {m.auto_run()}
                </Button>
              {/if}
              <Button size="sm" onclick={onEdit}>{m.auto_edit()}</Button>
              <Button
                size="sm"
                onclick={() => act(job.enabled ? 'disable' : 'enable')}
              >
                {job.enabled ? m.auto_pause() : m.auto_resume()}
              </Button>
              {#if topic}
                <Button
                  size="sm"
                  variant="ghost"
                  onclick={() => void goto(topicLink(topic.chatId))}
                >
                  {m.auto_open()}
                </Button>
              {/if}
              <Button
                size="sm"
                variant="ghost"
                onclick={() => {
                  asking = true
                }}
              >
                {m.auto_delete()}
              </Button>
            </div>
            <AutomationRuns {job} />
          {/if}
        </div>
      {/if}
    </div>
  </div>
</article>

<AlertDialog
  bind:open={asking}
  title={m.auto_delete_title({ name: job.name })}
  description={m.auto_delete_text()}
  confirmLabel={m.auto_delete()}
  tone="danger"
  onConfirm={() => act('delete')}
/>

<style>
  @layer components {
    .head {
      grid-template-columns: var(--margin) minmax(0, 1fr) auto;
      align-items: baseline;
      width: 100%;
      padding: 0.5rem 0.625rem 0.5rem 0;
      border-radius: var(--radius-md);
      text-align: start;

      &:hover {
        background: var(--hover);
      }

      &[data-off] .name {
        color: var(--ink-3);
      }
    }

    .text {
      display: grid;
      min-width: 0;
    }

    .name {
      font-weight: 500;
      line-height: var(--line-sm);
    }

    .detail {
      overflow: hidden;
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--ink-3);
    }

    .state {
      font-size: var(--text-sm);
    }

    .running {
      color: var(--ember-text);
    }

    .failed,
    .error {
      color: var(--danger);
    }

    .body {
      display: grid;
      gap: 0.75rem;
      padding: 0.25rem 0.625rem 1.5rem var(--margin);
    }

    .message {
      line-height: 1.55;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      color: var(--ink-2);
    }

    .command {
      display: flex;
      gap: 0.5rem;
      align-items: center;
      font-size: var(--text-sm);
      color: var(--ink-3);

      & code {
        overflow: hidden;
        font-family: var(--font-mono);
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--ink);
      }
    }

    .error {
      font-size: var(--text-sm);
      overflow-wrap: anywhere;
    }

    .acts {
      display: flex;
      flex-wrap: wrap;
      gap: 0.375rem;
    }
  }
</style>
