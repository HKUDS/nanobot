<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right'
  import Quote from '@lucide/svelte/icons/quote'
  import Square from '@lucide/svelte/icons/square'
  import type { Snippet } from 'svelte'

  import CrewCat from '#lib/components/brand/crew-cat.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { tenths } from '#lib/state/clock.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import type { Step } from '#lib/types/thread.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { linger, soft } from '#lib/utils/motion.js'
  import { asSubtask, canStop, stateName } from '#lib/utils/subtasks.js'
  import {
    describe,
    isWatched,
    quoteOf,
    toolKind,
  } from '#lib/utils/tools.js'
  import { waitLeft } from '#lib/utils/wait.js'

  import {
    isActiveSubagentTask,
    type ObservedSubagentTask,
  } from '../../../../../packages/client-core/subagent-tasks'
  import StepDetail from './step-detail.svelte'

  interface Props {
    step: Step
    turn: Turn
    /**
     * Whom it sent off. The step is then all about them.
     */
    task?: ObservedSubagentTask
    /**
     * Their colour.
     */
    hue?: string
    /**
     * It is looked at in the graph.
     */
    pointed?: boolean
    /**
     * Whether the user opened or closed it.
     */
    chosen?: boolean
    onChoose: (open: boolean) => void
    onPoint: (over: boolean) => void
    /**
     * Its part of the graph, in the margin.
     */
    lanes?: Snippet
  }

  let {
    step,
    turn,
    task,
    hue,
    pointed = false,
    chosen,
    onChoose,
    onPoint,
    lanes,
  }: Props = $props()

  /**
   * What is over sooner than this only flickers by.
   */
  const WORTH_MS = 700

  const room = getRoom()

  /**
   * The last thing done can be watched until the next one begins.
   */
  const watched = $derived(
    step.type === 'tool' &&
      turn.latestStep === step &&
      isWatched(step) &&
      tenths.now - step.startedAt > WORTH_MS,
  )
  const byItself = $derived(
    watched ||
      (step.type === 'thought' && step.state === 'running') ||
      (step.type === 'tool' &&
        step.edits.length > 0 &&
        preferences.all.edits === 'diff'),
  )
  /**
   * It has something to unfold right here.
   */
  const folds = $derived(step.type !== 'withheld' && !task)
  const open = $derived(chosen ?? byItself)

  const subtask = $derived.by(() => {
    if (!task) return
    if (isActiveSubagentTask(task)) void tenths.now
    return asSubtask(task)
  })
  const helps = $derived(
    step.type === 'tool' && toolKind(step.name) === 'delegate',
  )
  const saying = $derived(
    subtask ? { verb: subtask.title } : describe(step),
  )
  const running = $derived(step.state === 'running')
  const ms = $derived.by(() => {
    if (subtask) return subtask.ms
    return running ? Math.max(0, tenths.now - step.startedAt) : step.ms
  })
  const left = $derived(
    step.type === 'tool' ? waitLeft(step, tenths.now) : undefined,
  )
  const time = $derived.by(() => {
    if (left !== undefined) {
      return m.tool_wait_left({ time: formatDuration(left) })
    }
    return ms >= 50 ? formatDuration(ms) : ''
  })
  const counts = $derived(
    step.type === 'tool' ? step.edits.at(-1) : undefined,
  )

  function press() {
    if (subtask) {
      room().show({ type: 'task', taskId: subtask.id })
    } else if (step.type === 'withheld') {
      const { id, ref } = step
      void attempt(
        () => room().thread.reveal(turn, id, ref),
        m.agent_withheld_failed(),
      )
    } else {
      onChoose(!open)
    }
  }
</script>

<li
  class="step"
  in:soft
  data-step={step.id}
  data-state={step.state}
  data-type={step.type}
  data-pointed={pointed || undefined}
  data-crew={subtask?.state}
  onpointerenter={() => onPoint(true)}
  onpointerleave={() => onPoint(false)}
>
  {@render lanes?.()}
  <button
    type="button"
    class="line"
    aria-expanded={folds ? open : undefined}
    aria-label={subtask && m.task_open({ title: subtask.title })}
    title={left === undefined ? undefined : m.tool_wait_hint()}
    onclick={press}
  >
    <span class="what">
      {#if helps}
        <span class="who" style:color={hue}>
          <CrewCat live={subtask?.state === 'running'} />
        </span>
      {/if}
      <span class="verb">{saying.verb}</span>
      {#if saying.subject}<code>{saying.subject}</code>{/if}
      {#if subtask && subtask.state !== 'done'}
        <span class="state">{stateName(subtask.state)}</span>
      {/if}
      {#if counts?.added}
        <span class="ui-fact added">+{counts.added}</span>
      {/if}
      {#if counts?.deleted}
        <span class="ui-fact deleted">−{counts.deleted}</span>
      {/if}
      <span class="chevron" aria-hidden="true">
        <ChevronRight size={12} />
      </span>
    </span>
    <span class="ui-fact">{time}</span>
  </button>
  {#if subtask && canStop(subtask)}
    <div class="act">
      <Button
        variant="ghost"
        size="sm"
        icon
        aria-label={m.agent_task_stop({ title: subtask.title })}
        onclick={() => void attempt(() => room().crew.stop(subtask.id))}
      >
        <Square size={10} fill="currentColor" aria-hidden="true" />
      </Button>
    </div>
  {:else if step.type !== 'withheld' && !room().quiet && !running}
    <div class="act">
      <Button
        variant="ghost"
        size="sm"
        icon
        aria-label={m.quote_step()}
        onclick={() =>
          room().quote({
            text: quoteOf(step),
            turnId: turn.id,
            stepId: step.id,
          })
        }
      >
        <Quote size={12} aria-hidden="true" />
      </Button>
    </div>
  {/if}
  {#if folds}
    <div class="ui-reveal" data-open={open || undefined} inert={!open}>
      <div>
        {#if open}
          <div out:linger><StepDetail {step} brief={!chosen} /></div>
        {/if}
      </div>
    </div>
  {/if}
</li>

<style>
  @layer components {
    .step {
      position: relative;
    }

    .act {
      position: absolute;
      inset: 0.0625rem 0 auto auto;
      opacity: 0;
      transition: opacity var(--time-tint) linear;

      .step:is(:hover, :focus-within) > & {
        opacity: 1;
      }
    }

    /* The margin is for the graph, so how long it took is at the end. */
    .line {
      display: flex;
      gap: 0.75rem;
      align-items: baseline;
      width: 100%;
      min-height: 1.625rem;
      padding: 0.1875rem 1.875rem 0.1875rem var(--margin);
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      text-align: start;
      color: var(--ink-2);
      cursor: default;

      &:hover,
      .step[data-pointed] & {
        color: var(--ink);
      }

      .step[data-state='failed'] & {
        color: var(--danger);
      }
    }

    .what {
      display: flex;
      flex: 1;
      gap: 0.375rem;
      align-items: baseline;
      min-width: 0;
    }

    .who {
      display: grid;
      flex: none;
      align-self: center;
    }

    .state {
      flex: none;
      font-size: var(--text-xs);
      color: var(--ink-3);

      .step[data-crew='error'] & {
        color: var(--danger);
      }

      .step:is([data-crew='incomplete'], [data-crew='interrupted']) & {
        color: var(--warning);
      }
    }

    .verb {
      flex-shrink: 0;

      .step:is([data-type='remark'], [data-crew]) & {
        flex-shrink: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .step[data-state='running'] & {
        color: var(--ink);
      }
    }

    code {
      min-width: 0;
      overflow: hidden;
      font-family: var(--font-mono);
      font-size: var(--text-xs);
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--ink-3);
    }

    .added {
      color: var(--success);
    }

    .deleted {
      color: var(--danger);
    }

    .chevron {
      display: grid;
      flex-shrink: 0;
      align-self: center;
      color: var(--ink-3);
      opacity: 0;
      transition:
        rotate var(--time-move) var(--glide),
        opacity var(--time-tint) linear;

      .line:is(:hover, :focus-visible) &,
      .step[data-crew] &,
      .line[aria-expanded='true'] & {
        opacity: 1;
      }

      .line[aria-expanded='true'] & {
        rotate: 90deg;
      }
    }
  }
</style>
