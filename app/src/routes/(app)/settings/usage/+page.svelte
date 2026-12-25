<script lang="ts">
  import CalendarDays from '@lucide/svelte/icons/calendar-days'
  import ChartColumnStacked from '@lucide/svelte/icons/chart-column-stacked'
  import DatabaseZap from '@lucide/svelte/icons/database-zap'
  import Layers from '@lucide/svelte/icons/layers'
  import Send from '@lucide/svelte/icons/send'
  import Sigma from '@lucide/svelte/icons/sigma'
  import Split from '@lucide/svelte/icons/split'

  import { fetchUsage } from '#lib/api/settings.js'
  import Section from '#lib/components/settings/section.svelte'
  import ToggleGroup from '#lib/components/ui/toggle-group.svelte'
  import DayChart from '#lib/components/usage/day-chart.svelte'
  import Figure from '#lib/components/usage/figure.svelte'
  import ModelUse from '#lib/components/usage/model-use.svelte'
  import PurposeBar from '#lib/components/usage/purpose-bar.svelte'
  import YearMap from '#lib/components/usage/year-map.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { minutes } from '#lib/state/clock.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { Shelf } from '#lib/state/shelf.svelte.js'
  import { compact, percent, whole } from '#lib/utils/number.js'
  import {
    colorAt,
    keyOf,
    kindSeries,
    lastDays,
    modelSeries,
    purposes,
    ranked,
    sumOf,
  } from '#lib/utils/usage.js'

  const host = getHost()
  const shelf = new Shelf(() => fetchUsage(host().gateway.http))

  /**
   * It goes on while someone looks at it.
   */
  const EVERY_MS = 15_000
  $effect(() => {
    void shelf.load()
    const timer = setInterval(() => void shelf.load(), EVERY_MS)
    return () => clearInterval(timer)
  })

  let split = $state('model')

  const usage = $derived(shelf.current)
  const dates = $derived(lastDays(30, minutes.now))
  const month = $derived(
    (usage?.days ?? []).filter(
      ({ date }) => new Date(`${date}T00:00`).getTime() >= (dates[0] ?? 0),
    ),
  )
  const tokens = $derived(
    usage?.total_tokens_30d ?? sumOf(month, (day) => day.total_tokens),
  )
  const requests = $derived(
    usage?.requests_30d ?? sumOf(month, (day) => day.requests),
  )
  const failed = $derived(usage?.failed_requests_30d ?? 0)
  /**
   * Rounded down, so that all means all.
   */
  const answered = $derived(
    Math.floor(((requests - failed) / Math.max(1, requests)) * 1000) / 1000,
  )
  const cached = $derived(usage?.cache_read_rate_30d ?? 0)
  const models = $derived(usage ? ranked(usage) : [])
  const uses = $derived(purposes(month))

  const series = $derived.by(() => {
    if (!usage) return []
    return split === 'model'
      ? modelSeries(usage, dates, m.usage_other())
      : kindSeries(usage, dates, {
          cached: m.usage_cached(),
          fresh: m.usage_fresh(),
          written: m.usage_written(),
        })
  })

  function labelOf(name: string): string {
    const row = host().settings?.providers.find(
      (provider) => provider.name === name,
    )
    return row?.label ?? name
  }
</script>

{#if usage && !usage.total_tokens_365d && tokens === 0}
  <p class="ui-empty">{m.usage_none()}</p>
{:else if usage}
  <div class="figures ui-part">
    <Figure
      icon={Sigma}
      label={m.usage_tokens_month()}
      value={compact(tokens)}
      notes={[
        m.usage_per_day({ count: compact(tokens / 30) }),
        m.usage_year_count({
          count: compact(usage.total_tokens_365d ?? tokens),
        }),
      ]}
    />
    <Figure
      icon={DatabaseZap}
      label={m.usage_cached()}
      value={percent(cached)}
      notes={[
        m.usage_cached_count({
          count: compact(usage.cache_read_tokens_30d ?? 0),
        }),
      ]}
    >
      <span class="level" style:--share={cached}></span>
    </Figure>
    <Figure
      icon={Send}
      label={m.usage_requests_label()}
      value={whole(requests)}
      notes={[
        m.usage_answered({
          share: percent(answered),
        }),
        `${m.usage_failed()}: ${whole(failed)}`,
      ]}
    />
  </div>

  <Section title={m.usage_trend()} icon={ChartColumnStacked}>
    {#snippet tools()}
      <ToggleGroup
        bind:value={() => split, (value) => (split = value || split)}
        options={[
          { value: 'model', label: m.usage_models() },
          { value: 'kind', label: m.usage_kinds() },
        ]}
        aria-label={m.usage_trend()}
      />
    {/snippet}
    {#key split}
      <DayChart {dates} {series} label={m.usage_trend()} />
    {/key}
  </Section>

  <Section title={m.usage_calendar()} icon={CalendarDays}>
    <YearMap days={usage.days} end={minutes.now} />
    <dl>
      <div>
        <dt>{m.usage_days_month()}</dt>
        <dd>{whole(usage.active_days_30d ?? 0)}</dd>
      </div>
      <div>
        <dt>{m.usage_streak_now()}</dt>
        <dd>{whole(usage.current_streak_days ?? 0)}</dd>
      </div>
      <div>
        <dt>{m.usage_streak()}</dt>
        <dd>{whole(usage.longest_streak_days ?? 0)}</dd>
      </div>
      <div>
        <dt>{m.usage_peak()}</dt>
        <dd>{compact(usage.peak_day_tokens ?? 0)}</dd>
      </div>
    </dl>
  </Section>

  {#if models.length > 0}
    <Section
      title={m.usage_models()}
      note={m.usage_models_note()}
      icon={Layers}
    >
      <ul>
        {#each models as use, rank (keyOf(use))}
          <ModelUse
            {use}
            color={colorAt(rank)}
            most={models[0]?.total_tokens ?? 1}
            all={tokens}
            source={labelOf(use.provider)}
          />
        {/each}
      </ul>
    </Section>
  {/if}
  {#if uses.length > 0}
    <Section
      title={m.usage_purpose()}
      note={m.usage_models_note()}
      icon={Split}
    >
      <PurposeBar items={uses} />
    </Section>
  {/if}
  {#if usage.estimated_tokens_30d}
    <p class="note">{m.usage_estimated()}</p>
  {/if}
{:else if shelf.problem}
  <p class="note">{m.problem_change()}</p>
{:else}
  <div class="figures" aria-hidden="true">
    {#each { length: 3 } as _, index (index)}<div class="wait"></div>{/each}
  </div>
{/if}

<style>
  .figures {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr));
    gap: 0.5rem;
    margin-block-end: 2.25rem;
  }

  .wait {
    height: 8.5rem;
    border-radius: var(--radius-xl);
    corner-shape: var(--corner-shape);
    background: var(--well);
  }

  .level {
    display: block;
    height: 6px;
    margin-block-end: 0.5rem;
    overflow: hidden;
    border-radius: 3px;
    background: var(--faint);

    &::after {
      display: block;
      width: calc(var(--share) * 100%);
      height: 100%;
      border-radius: inherit;
      background: var(--chart-2);
      content: '';
    }
  }

  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  dl {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(8rem, 1fr));
    gap: 0.75rem;
    margin: 1rem 0 0;
  }

  dt {
    font-size: var(--text-xs);
    color: var(--ink-3);
  }

  dd {
    margin: 0;
    font-size: var(--text-lg);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .note {
    margin-block-start: 1.5rem;
    font-size: var(--text-sm);
    color: var(--ink-3);
  }
</style>
