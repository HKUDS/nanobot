<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { getLocale } from '#lib/paraglide/runtime.js'
  import { compact } from '#lib/utils/number.js'
  import { shortDate } from '#lib/utils/time.js'
  import { byDay, lastDays, type Usage } from '#lib/utils/usage.js'

  interface Props {
    days: Usage['days']
    end: number
  }

  let { days, end }: Props = $props()

  const WEEKS = 53
  /**
   * How dark a day is goes by its place among all others, or one very busy
   * day would leave the rest empty.
   */
  const LEVELS = [0.25, 0.5, 0.75, 0.93]

  /**
   * Weeks stand upright, and begin with Monday.
   */
  const weekday = $derived((new Date(end).getDay() + 6) % 7)
  const dates = $derived(lastDays((WEEKS - 1) * 7 + weekday + 1, end))
  const found = $derived(byDay(days))
  const amounts = $derived(
    dates.map((at) => found.get(at)?.total_tokens ?? 0),
  )
  const sorted = $derived(amounts.filter(Boolean).toSorted((a, b) => a - b))
  const limits = $derived(
    LEVELS.map(
      (share) => sorted[Math.floor(share * (sorted.length - 1))] ?? 0,
    ),
  )

  let looked = $state<number>()
  const shown = $derived(looked ?? dates.length - 1)

  const months = $derived.by(() => {
    const name = new Intl.DateTimeFormat(getLocale(), { month: 'short' })
    return dates
      .map((at, index) => ({
        at: new Date(at),
        week: Math.floor(index / 7),
      }))
      .filter(({ at }) => at.getDate() === 1)
      .map(({ at, week }) => ({ week, name: name.format(at) }))
      .filter(({ week }) => week < WEEKS - 1)
  })

  function levelOf(tokens: number): number {
    if (tokens === 0) return 0
    return 1 + limits.filter((limit) => tokens >= limit).length
  }

  function handleMove(event: PointerEvent) {
    const cell = (event.target as Element).closest<HTMLElement>('[data-at]')
    looked = cell ? Number(cell.dataset.at) : undefined
  }
</script>

<!-- A square for each day of the last year, darker the more was used. -->
<div class="year">
  <div class="view" {@attach (node) => void (node.scrollLeft = 9999)}>
    <div class="map" style:--weeks={WEEKS}>
      {#each months as { week, name } (week)}
        <span class="month" style:grid-column={week + 1}>{name}</span>
      {/each}
      <div
        class="cells"
        role="img"
        aria-label={m.usage_calendar()}
        onpointermove={handleMove}
        onpointerleave={() => (looked = undefined)}
      >
        {#each amounts as tokens, index (index)}
          <span
            data-at={index}
            data-level={levelOf(tokens)}
            data-looked={index === looked || undefined}
          ></span>
        {/each}
      </div>
    </div>
  </div>
  <p>
    <span>
      <strong>{compact(amounts[shown] ?? 0)}</strong>
      {shortDate(dates[shown] ?? 0)}
    </span>
    <span class="key" aria-hidden="true">
      {m.usage_less()}
      {#each { length: 6 } as _, level (level)}
        <span data-level={level}></span>
      {/each}
      {m.usage_more()}
    </span>
  </p>
</div>

<style>
  @layer components {
    .view {
      overflow-x: auto;
      scroll-behavior: auto;
      scrollbar-width: none;
    }

    .map {
      display: grid;
      grid-template-columns: repeat(var(--weeks), minmax(9px, 1fr));
      column-gap: 2px;
    }

    .month {
      grid-row: 1;
      width: 0;
      padding-block-end: 0.25rem;
      font-size: var(--text-fact);
      line-height: var(--line-xs);
      white-space: nowrap;
      color: var(--ink-3);
    }

    .cells {
      display: grid;
      grid-row: 2;
      grid-template-rows: repeat(7, auto);
      grid-template-columns: subgrid;
      grid-column: 1 / -1;
      grid-auto-flow: column;
      row-gap: 2px;

      & > span {
        aspect-ratio: 1;
      }
    }

    [data-level] {
      --much: 0%;
      border-radius: 2.5px;
      background: color-mix(
        in oklab,
        var(--chart-1) var(--much),
        var(--well)
      );

      &[data-level='1'] {
        --much: 24%;
      }

      &[data-level='2'] {
        --much: 42%;
      }

      &[data-level='3'] {
        --much: 62%;
      }

      &[data-level='4'] {
        --much: 82%;
      }

      &[data-level='5'] {
        --much: 100%;
      }

      &[data-looked] {
        outline: 1.5px solid var(--ink);
        outline-offset: 0;
      }
    }

    p {
      display: flex;
      flex-wrap: wrap;
      gap: 0.25rem 1rem;
      justify-content: space-between;
      padding-block-start: 0.625rem;
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    strong {
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: var(--ink);
    }

    .key {
      display: flex;
      gap: 3px;
      align-items: center;
      font-size: var(--text-xs);

      & > span {
        width: 10px;
        height: 10px;

        &:first-of-type {
          margin-inline-start: 0.25rem;
        }

        &:last-of-type {
          margin-inline-end: 0.25rem;
        }
      }
    }
  }
</style>
