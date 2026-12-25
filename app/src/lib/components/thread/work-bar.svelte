<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right'

  import CrewCat from '#lib/components/brand/crew-cat.svelte'
  import Stripes from '#lib/components/brand/stripes.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { tenths } from '#lib/state/clock.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import type { Step } from '#lib/types/thread.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { spread } from '#lib/utils/motion.js'
  import type {
    GraphStep,
    GraphTask,
    RunGraph,
  } from '#lib/utils/run-graph.js'
  import { sayDone, sayLive, timeOf } from '#lib/utils/turn-summary.js'

  import RunGraphView from './run-graph.svelte'

  interface Props {
    turn: Turn
    steps: readonly Step[]
    /**
     * The agent is at it now.
     */
    live: boolean
    /**
     * Nothing came before it in the turn.
     */
    first: boolean
    open: boolean
    graph: RunGraph
    /**
     * What is looked at, in the graph or in the list.
     */
    pointed?: string
    onToggle: () => void
    onPoint: (id: string | undefined) => void
    onOpen: (mark: GraphStep | GraphTask) => void
  }

  let {
    turn,
    steps,
    live,
    first,
    open,
    graph,
    pointed,
    onToggle,
    onPoint,
    onOpen,
  }: Props = $props()

  /**
   * Fewer say nothing by their shape.
   */
  const FEWEST = 2

  /**
   * More of them are a number.
   */
  const MOST_CATS = 6

  /**
   * Whom it sent off here, and not before.
   */
  const crew = $derived(graph.tasks.filter(({ from }) => from >= 0))

  const now = $derived(live ? tenths.now : 0)
  /**
   * The turn came to an end right here.
   */
  const outcome = $derived(
    turn.blocks.at(-1)?.type === 'work' && turn.latestWork?.steps === steps
      ? turn.outcome
      : undefined,
  )
  const ms = $derived(
    timeOf(steps, live ? now : undefined, first ? turn.startedAt : 0),
  )
  const summary = $derived(
    live ? sayLive(turn, steps, now) : sayDone(steps, outcome),
  )
  /**
   * A number that goes up is no reason to say it all again.
   */
  const kind = $derived(live ? summary.replaceAll(/\d+/gu, '') : '')
  const count = $derived(graph.steps.length + graph.tasks.length)
</script>

<!--
  One quiet line for some of the work: how long, and how much of it. Press
  it for every step.
-->
<button
  type="button"
  class="bar ui-margin"
  aria-expanded={open}
  data-failed={outcome === 'failed' || undefined}
  onclick={onToggle}
>
  <span class="ui-fact" data-live={live || undefined}>
    {ms >= 50 ? formatDuration(ms) : ''}
  </span>
  <span class="line">
    {#if live}<Stripes size={12} class="working" />{/if}
    {#key kind}
      <span class="summary" data-moving={live || undefined}>
        {summary}
      </span>
    {/key}
    <span class="chevron" aria-hidden="true">
      <ChevronRight size={14} />
    </span>
    {#if crew.length > 0}
      <span class="crew" transition:spread>
        {#each crew.slice(0, MOST_CATS) as task (task.id)}
          <span
            class="cat"
            role="presentation"
            data-tone={task.tone}
            data-pointed={task.id === pointed || undefined}
            style:--crew={task.hue}
            onpointerenter={() => onPoint(task.id)}
            onpointerleave={() => onPoint(undefined)}
            onclick={(event) => {
              event.stopPropagation()
              onOpen(task)
            }}
          >
            <CrewCat live={task.live} />
          </span>
        {/each}
        {#if crew.length > MOST_CATS}
          <span class="ui-fact">+{crew.length - MOST_CATS}</span>
        {/if}
      </span>
    {/if}
    {#if count >= FEWEST}
      <span class="shape" transition:spread>
        <RunGraphView
          {graph}
          {live}
          stopped={outcome === 'cancelled'}
          {pointed}
          {onPoint}
          {onOpen}
        />
      </span>
    {/if}
  </span>
  <span class="ui-spoken">{open ? m.turn_hide() : m.turn_show()}</span>
</button>

<style>
  @layer components {
    .bar {
      align-items: center;
      width: 100%;
      min-height: var(--row);
      border-radius: var(--radius-sm);
      text-align: start;
      cursor: default;

      & > .ui-fact[data-live] {
        color: var(--ember-text);
      }
    }

    .line {
      display: flex;
      gap: 0.25rem;
      align-items: center;
      min-width: 0;
      font-size: var(--text-sm);
      color: var(--ink-2);
    }

    .line > :global(.working) {
      margin-inline-end: 0.25rem;
      color: var(--ember);
    }

    .summary {
      min-width: 0;
      overflow: hidden;
      font-variant-numeric: tabular-nums;
      text-overflow: ellipsis;
      white-space: nowrap;

      &[data-moving] {
        animation: ui-enter 240ms linear;
      }

      .bar:hover & {
        color: var(--ink);
      }

      .bar[data-failed] & {
        color: var(--danger);
      }
    }

    .crew {
      display: flex;
      flex: none;
      align-items: center;
      margin-inline-start: 0.375rem;
    }

    .cat {
      display: grid;
      padding: 0.25rem 0.125rem;
      color: var(--crew);
      transition: scale var(--time-move) var(--glide);

      &[data-tone='failed'] {
        color: var(--danger);
      }

      &[data-pointed] {
        scale: 1.2;
      }
    }

    .shape {
      flex: none;
      margin-inline-start: 0.5rem;

      @container pane (width < 40rem) {
        margin-inline-start: 0;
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
  }
</style>
