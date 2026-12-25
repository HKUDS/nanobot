<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right'

  import { m } from '#lib/paraglide/messages.js'
  import { tenths } from '#lib/state/clock.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import type { Step } from '#lib/types/thread.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { soft } from '#lib/utils/motion.js'
  import { describe } from '#lib/utils/tools.js'

  import StepDetail from './step-detail.svelte'

  interface Props {
    step: Step
    turn: Turn
  }

  let { step, turn }: Props = $props()

  const room = getRoom()

  /**
   * A thought is worth reading while it is being had.
   */
  let chosen = $state<boolean>()
  const byItself = $derived(
    (step.type === 'thought' && step.state === 'running') ||
      (step.type === 'tool' &&
        step.edits.length > 0 &&
        preferences.all.edits === 'diff'),
  )
  const open = $derived(chosen ?? byItself)

  const saying = $derived(describe(step))
  const running = $derived(step.state === 'running')
  const ms = $derived(
    running ? Math.max(0, tenths.now - step.startedAt) : step.ms,
  )
  const counts = $derived(
    step.type === 'tool' ? step.edits.at(-1) : undefined,
  )

  function press() {
    if (step.type === 'withheld') {
      const { id, ref } = step
      void attempt(
        () => room().thread.reveal(turn, id, ref),
        m.agent_withheld_failed(),
      )
    } else {
      chosen = !open
    }
  }
</script>

<li class="step" in:soft data-state={step.state} data-type={step.type}>
  <button
    type="button"
    class="line ui-margin"
    aria-expanded={step.type === 'withheld' ? undefined : open}
    onclick={press}
  >
    <span class="ui-fact">{ms >= 50 ? formatDuration(ms) : ''}</span>
    <span class="what">
      <span class="verb">{saying.verb}</span>
      {#if saying.subject}<code>{saying.subject}</code>{/if}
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
  </button>
  {#if step.type !== 'withheld'}
    <div class="ui-reveal" data-open={open || undefined} inert={!open}>
      <div>
        {#if open}<StepDetail {step} />{/if}
      </div>
    </div>
  {/if}
</li>

<style>
  @layer components {
    .line {
      align-items: baseline;
      width: 100%;
      min-height: 1.625rem;
      padding-block: 0.1875rem;
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      text-align: start;
      color: var(--ink-2);
      cursor: default;

      &:hover {
        color: var(--ink);
      }

      .step[data-state='failed'] & {
        color: var(--danger);
      }
    }

    .what {
      display: flex;
      gap: 0.375rem;
      align-items: baseline;
      min-width: 0;
    }

    .verb {
      flex-shrink: 0;

      .step:is([data-type='remark']) & {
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
      .line[aria-expanded='true'] & {
        opacity: 1;
      }

      .line[aria-expanded='true'] & {
        rotate: 90deg;
      }
    }
  }
</style>
