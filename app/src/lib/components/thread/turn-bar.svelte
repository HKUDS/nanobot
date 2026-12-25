<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right'

  import Stripes from '#lib/components/brand/stripes.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { tenths } from '#lib/state/clock.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { summarise } from '#lib/utils/turn-summary.js'

  interface Props {
    turn: Turn
    open: boolean
    onToggle: () => void
  }

  let { turn, open, onToggle }: Props = $props()

  const live = $derived(!turn.ended)
  const now = $derived(live ? tenths.now : 0)
  const ms = $derived(live ? Math.max(0, now - turn.startedAt) : turn.ms)
  const summary = $derived(summarise(turn, now))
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
    {ms > 0 ? formatDuration(ms) : ''}
  </span>
  <span class="line">
    {#if live}<Stripes size={12} class="working" />{/if}
    {#key live ? summary : ''}
      <span class="summary" data-live={live || undefined}>{summary}</span>
    {/key}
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

      &[data-live] {
        animation: ui-enter 240ms linear;
      }

      .bar:hover & {
        color: var(--ink);
      }

      .bar[data-failed] & {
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
  }
</style>
