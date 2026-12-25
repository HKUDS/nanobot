<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right'

  import type { TraceStep } from '#lib/types/agent.js'
  import { formatDuration } from '#lib/utils/duration.js'

  interface Props {
    steps: readonly TraceStep[]
    /**
     * What the work came to, or how far it is.
     */
    summary: string
    /**
     * How long the whole turn took. Without it, the steps are added up.
     */
    ms?: number
    /**
     * The turn itself failed. A failed step the agent got past is not this.
     */
    failed?: boolean
    open?: boolean
    class?: string
  }

  let {
    steps,
    summary,
    ms,
    failed = false,
    open = $bindable(false),
    class: className = '',
  }: Props = $props()

  const id = $props.id()

  const total = $derived(
    ms ?? steps.reduce((sum, step) => sum + step.ms, 0),
  )
</script>

<!--
  One quiet line for the work behind an answer, and every step behind that.
  The face in the console shows that the agent is busy; this says with what.
-->
<div class="trace {className}" data-failed={failed || undefined}>
  <button
    type="button"
    class="bar ui-margin"
    aria-expanded={open}
    aria-controls="{id}-steps"
    onclick={() => (open = !open)}
  >
    <span class="ui-fact">{formatDuration(total)}</span>
    <span class="line">
      <span class="summary">{summary}</span>
      <span class="chevron" aria-hidden="true">
        <ChevronRight size={14} />
      </span>
    </span>
  </button>

  <div
    class="ui-reveal"
    id="{id}-steps"
    data-open={open || undefined}
    inert={!open}
  >
    <ol>
      {#each steps as step (step.id)}
        <li class="step ui-margin" data-state={step.state}>
          <span class="ui-fact">{formatDuration(step.ms)}</span>
          <span class="what">
            {step.verb}
            {#if step.subject}<code>{step.subject}</code>{/if}
          </span>
        </li>
      {/each}
    </ol>
  </div>
</div>

<style>
  @layer components {
    .bar {
      align-items: center;
      width: 100%;
      min-height: var(--row);
      border-radius: var(--radius-sm);
      text-align: start;
      cursor: default;
    }

    .line {
      display: flex;
      align-items: center;
      gap: 0.25rem;
      min-width: 0;
      font-size: var(--text-sm);
      color: var(--ink-2);
    }

    .summary {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;

      .bar:hover & {
        color: var(--ink);
      }

      .trace[data-failed] & {
        color: var(--danger);
      }
    }

    .chevron {
      display: grid;
      flex-shrink: 0;
      color: var(--ink-3);
      transition: rotate var(--time-move) var(--glide);

      .bar[aria-expanded='true'] & {
        rotate: 90deg;
      }
    }

    ol {
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .step {
      align-items: baseline;
      min-height: 1.5rem;
      font-size: var(--text-sm);
      color: var(--ink-2);

      &:last-child {
        margin-block-end: var(--space-2);
      }

      &[data-state='failed'] {
        color: var(--danger);
      }

      code {
        font-family: var(--font-mono);
        font-size: var(--text-xs);
        overflow-wrap: anywhere;
        color: var(--ink-3);
      }
    }
  }
</style>
