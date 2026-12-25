<script lang="ts">
  import ChevronLeft from '@lucide/svelte/icons/chevron-left'
  import ChevronRight from '@lucide/svelte/icons/chevron-right'

  import Button from '#lib/components/ui/button.svelte'
  import Swap from '#lib/components/ui/swap.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { minutes } from '#lib/state/clock.svelte.js'
  import type { SessionAutomationJob } from '#lib/types/automations.js'
  import { roam } from '#lib/utils/roam.js'
  import {
    daysOf,
    monthAfter,
    type Occasion,
    occasionsByDay,
  } from '#lib/utils/run-calendar.js'
  import { weekdayName } from '#lib/utils/schedule.js'
  import {
    monthName,
    shortDate,
    startOfDay,
    startOfMonth,
  } from '#lib/utils/time.js'

  interface Props {
    jobs: readonly SessionAutomationJob[]
    /**
     * The day looked at, if one is.
     */
    day: number | undefined
    onDay: (day: number | undefined, occasions: Occasion[]) => void
  }

  let { jobs, day, onDay }: Props = $props()

  const DAY = 86_400_000

  const today = $derived(startOfDay(minutes.now))
  let month = $state(startOfMonth(Date.now()))

  const days = $derived(daysOf(month))
  const byDay = $derived(occasionsByDay(jobs, (days.at(-1) ?? month) + DAY))

  function choose(at: number) {
    if (at === day) onDay(undefined, [])
    else onDay(at, byDay.get(at) ?? [])
  }

  /**
   * Where in the day it falls, from its beginning to its end.
   */
  function placeOf({ at }: Occasion): number {
    return (at - startOfDay(at)) / DAY
  }
</script>

<!--
  A month of runs. Each day is a line from midnight to midnight, with a
  mark where something ran or will.
-->
<section class="month ui-part" aria-label={monthName(month)}>
  <header>
    <Swap of={month}><h2>{monthName(month)}</h2></Swap>
    <Button
      size="sm"
      variant="ghost"
      icon
      aria-label={m.auto_month_before()}
      onclick={() => (month = monthAfter(month, -1))}
    >
      <ChevronLeft size={16} aria-hidden="true" />
    </Button>
    <Button
      size="sm"
      variant="ghost"
      icon
      aria-label={m.auto_month_after()}
      onclick={() => (month = monthAfter(month, 1))}
    >
      <ChevronRight size={16} aria-hidden="true" />
    </Button>
  </header>
  <div class="week" aria-hidden="true">
    {#each ['1', '2', '3', '4', '5', '6', '0'] as name (name)}
      <span>{weekdayName(name, 'short')}</span>
    {/each}
  </div>
  <Swap of={month}>
    <div class="days" {@attach roam('button')}>
      {#each days as at (at)}
        {const occasions = $derived(byDay.get(at) ?? [])}
        <button
          type="button"
          aria-pressed={at === day}
          aria-label={m.auto_day_runs({
            day: shortDate(at),
            count: occasions.length,
          })}
          data-today={at === today || undefined}
          data-other={startOfMonth(at) !== month || undefined}
          onclick={() => choose(at)}
        >
          <span class="number">{new Date(at).getDate()}</span>
          <span class="line">
            {#each occasions as occasion (occasion.id)}
              <span
                class="mark"
                data-status={occasion.run?.status ?? 'planned'}
                style:--at={placeOf(occasion)}
              ></span>
            {/each}
          </span>
        </button>
      {/each}
    </div>
  </Swap>
</section>

<style>
  @layer components {
    .month {
      --inset: 0.5rem;
      margin-inline-start: calc(var(--margin) - var(--inset));
      margin-block-end: 2rem;
    }

    header {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto auto;
      align-items: center;
      padding-inline-start: var(--inset);
    }

    h2 {
      font-size: var(--text-md);
      font-weight: 500;

      &::first-letter {
        text-transform: uppercase;
      }
    }

    .week,
    .days {
      display: grid;
      grid-template-columns: repeat(7, minmax(0, 1fr));
      gap: 2px;
    }

    .week > span {
      padding: 0.25rem var(--inset);
      font-size: var(--text-xs);
      color: var(--ink-3);
    }

    button {
      display: grid;
      gap: 0.5rem;
      align-content: space-between;
      height: 3.25rem;
      padding: 0.375rem var(--inset) 0.625rem;
      border-radius: var(--radius-md);
      text-align: start;

      &:hover {
        background: var(--hover);
      }

      &[aria-pressed='true'] {
        background: var(--well-hover);
      }

      &[data-other] {
        opacity: 0.45;
      }

      &[data-today] .number {
        color: var(--ember-text);
        font-weight: 600;
      }
    }

    .number {
      font-size: var(--text-xs);
      font-variant-numeric: tabular-nums;
      line-height: 1;
      color: var(--ink-2);
    }

    .line {
      position: relative;
      display: block;
      height: 5px;
    }

    .mark {
      position: absolute;
      inset-inline-start: calc(var(--at) * (100% - 5px));
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: var(--ink-2);

      &[data-status='error'] {
        z-index: 1;
        background: var(--danger);
      }

      &[data-status='planned'],
      &[data-status='skipped'] {
        background: var(--chart-rest);
      }
    }
  }
</style>
