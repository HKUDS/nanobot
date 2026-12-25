<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right'

  import Stripes from '#lib/components/brand/stripes.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { tenths } from '#lib/state/clock.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { spread } from '#lib/utils/motion.js'
  import type { RunMap } from '#lib/utils/run-map.js'
  import { summarise } from '#lib/utils/turn-summary.js'

  import RunMapView from './run-map.svelte'

  interface Pointed {
    ms: number
    text: string
  }

  interface Props {
    turn: Turn
    open: boolean
    map: RunMap
    /**
     * What is looked at on the map, said here for as long as it is.
     */
    pointed?: Pointed
    onToggle: () => void
  }

  let { turn, open, map, pointed, onToggle }: Props = $props()

  /**
   * Fewer say nothing by their shape.
   */
  const FEWEST = 2

  const live = $derived(!turn.ended)
  const now = $derived(live ? tenths.now : 0)
  const whole = $derived(live ? Math.max(0, now - turn.startedAt) : turn.ms)
  const ms = $derived(pointed?.ms ?? whole)
  const summary = $derived(pointed?.text ?? summarise(turn, now))
  const count = $derived(map.steps.length + map.tasks.length)
</script>

<!--
  One quiet line for the work behind an answer: how long, and what it was
  or is. Press it for every step.
-->
<button
  type="button"
  class="bar ui-margin"
  aria-expanded={open}
  data-failed={turn.outcome === 'failed' || undefined}
  onclick={onToggle}
>
  <span class="ui-fact" data-live={live || undefined}>
    {ms >= 50 ? formatDuration(ms) : ''}
  </span>
  <span class="line">
    {#if live}<Stripes size={12} class="working" />{/if}
    {#key live || pointed ? summary : ''}
      <span class="summary" data-moving={live || pointed ? '' : undefined}>
        {summary}
      </span>
    {/key}
    {#if !open && count >= FEWEST}
      <span
        class="shape"
        style:--wide="{Math.min(14, 3 + count * 0.6)}rem"
        transition:spread
      >
        <RunMapView {map} small />
      </span>
    {/if}
    <span class="chevron" aria-hidden="true">
      <ChevronRight size={14} />
    </span>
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

    .shape {
      flex: 0 1 var(--wide);
      width: var(--wide);
      min-width: 0;
      margin-inline-start: 0.375rem;
      opacity: 0.8;

      .bar:hover & {
        opacity: 1;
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
