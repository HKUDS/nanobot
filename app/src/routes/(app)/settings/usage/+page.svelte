<script lang="ts">
  import { fetchUsage } from '#lib/api/settings.js'
  import Field from '#lib/components/settings/field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import ToggleGroup from '#lib/components/ui/toggle-group.svelte'
  import ShareList from '#lib/components/usage/share-list.svelte'
  import StretchBars from '#lib/components/usage/stretch-bars.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { Shelf } from '#lib/state/shelf.svelte.js'
  import { compact, percent, whole } from '#lib/utils/number.js'
  import { shortDate } from '#lib/utils/time.js'
  import { stretches, type Stretch, total } from '#lib/utils/usage.js'

  const RANGES = {
    month: {
      count: 30,
      size: 1,
      say: m.usage_in_month,
      name: (at: number) => shortDate(at),
    },
    year: {
      count: 52,
      size: 7,
      say: m.usage_in_year,
      name: (at: number) => m.usage_week_of({ date: shortDate(at) }),
    },
  }
  const PURPOSES: Record<string, () => string> = {
    user: m.usage_for_user,
    api: m.usage_for_api,
    cron: m.usage_for_cron,
    dream: m.usage_for_dream,
    system: m.usage_for_system,
  }

  const host = getHost()
  const shelf = new Shelf(() => fetchUsage(host().gateway.http))
  shelf.want()

  let choice = $state('month')
  let looked = $state<number>()

  const usage = $derived(shelf.current)
  const range = $derived(RANGES[choice as keyof typeof RANGES])
  const parts = $derived(
    stretches(usage?.days ?? [], { ...range, end: Date.now() }),
  )
  const sum = $derived(total(parts))
  const part = $derived(looked === undefined ? undefined : parts[looked])
  const shown = $derived(part ?? sum)

  const purposes = $derived(
    [...sum.sources]
      .map(([id, tokens]) => ({
        id,
        name: PURPOSES[id]?.() ?? id,
        tokens,
      }))
      .toSorted((a, b) => b.tokens - a.tokens),
  )
  const models = $derived(
    (usage?.providers_30d ?? [])
      .map((row) => ({
        id: `${row.provider}/${row.model}`,
        name: row.model,
        detail: speedOf(row.measured_output_tokens, row.generation_ms),
        tokens: row.total_tokens,
      }))
      .toSorted((a, b) => b.tokens - a.tokens),
  )

  function speedOf(written: number, ms: number): string | undefined {
    if (!ms) return undefined
    return m.usage_speed({
      speed: whole(Math.round((written * 1000) / ms)),
    })
  }

  function say(stretch: Stretch): string {
    return `${range.name(stretch.at)}: ${compact(stretch.tokens)} ${m.usage_tokens()}`
  }
</script>

{#if usage}
  <div class="ui-enter">
    <header>
      <div class="sum" aria-hidden="true">
        <p class="number">
          {compact(shown.tokens)}
          <span>{m.usage_tokens()}</span>
        </p>
        <p class="when">
          {part ? range.name(part.at) : range.say()} ·
          {m.usage_requests({ count: shown.requests })}
        </p>
      </div>
      <ToggleGroup
        bind:value={
          () => choice,
          (value) => {
            looked = undefined
            choice = value
          }
        }
        options={[
          { value: 'month', label: m.usage_month() },
          { value: 'year', label: m.usage_year() },
        ]}
        aria-label={m.usage_range()}
      />
    </header>
    {#key choice}
      <StretchBars {parts} bind:looked label={m.settings_usage()} {say} />
    {/key}
    <div class="ends ui-fact" aria-hidden="true">
      <span>{shortDate(parts[0]?.at ?? 0)}</span>
      <span>{shortDate(Date.now())}</span>
    </div>

    <dl>
      <div>
        <dt>{m.usage_read()}</dt>
        <dd>{compact(shown.read)}</dd>
      </div>
      <div>
        <dt>{m.usage_written()}</dt>
        <dd>{compact(shown.written)}</dd>
      </div>
      <div>
        <dt>{m.usage_cached()}</dt>
        <dd>{percent(shown.cached / Math.max(1, shown.read))}</dd>
      </div>
      <div>
        <dt>{m.usage_failed()}</dt>
        <dd>{whole(shown.failed)}</dd>
      </div>
    </dl>

    {#if models.length > 0}
      <Section title={m.usage_models()} note={m.usage_models_note()}>
        <ShareList items={models} />
      </Section>
    {/if}
    {#if purposes.length > 0}
      <Section title={m.usage_purpose()} note={range.say()}>
        <ShareList items={purposes} />
      </Section>
    {/if}
    <Section>
      <Field label={m.usage_days()}>
        <span class="ui-fact">{usage.active_days_30d ?? 0}</span>
      </Field>
      <Field label={m.usage_streak()}>
        <span class="ui-fact">{usage.longest_streak_days ?? 0}</span>
      </Field>
    </Section>
    {#if usage.estimated_tokens_30d}
      <p class="note">{m.usage_estimated()}</p>
    {/if}
  </div>
{:else if shelf.problem}
  <p class="note">{m.problem_change()}</p>
{/if}

<style>
  header {
    display: flex;
    gap: 1rem;
    justify-content: space-between;
    align-items: start;
    margin-block-end: 1.5rem;
  }

  .number {
    font-size: 2.5rem;
    font-weight: 650;
    line-height: 1.1;
    letter-spacing: -0.03em;
    font-variant-numeric: tabular-nums;

    & span {
      font-size: var(--text-md);
      font-weight: 400;
      letter-spacing: 0;
      color: var(--ink-3);
    }
  }

  .when,
  .note {
    font-size: var(--text-sm);
    color: var(--ink-3);
  }

  .ends {
    display: flex;
    justify-content: space-between;
    margin-block-start: 0.5rem;
  }

  dl {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(7rem, 1fr));
    gap: 1rem;
    margin: 1.5rem 0 2.5rem;
  }

  dt {
    font-size: var(--text-sm);
    color: var(--ink-3);
  }

  dd {
    margin: 0;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
</style>
