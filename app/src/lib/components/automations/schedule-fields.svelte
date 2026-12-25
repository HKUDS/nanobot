<script lang="ts">
  import Field from '#lib/components/settings/field.svelte'
  import PlainField from '#lib/components/settings/plain-field.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import MomentField from '#lib/components/ui/moment-field.svelte'
  import Select from '#lib/components/ui/select.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { type Plan, weekdayName } from '#lib/utils/schedule.js'

  interface Props {
    plan: Plan
  }

  let { plan = $bindable() }: Props = $props()

  const rhythms = [
    { value: 'once', label: m.auto_kind_once() },
    { value: 'every', label: m.auto_kind_every() },
    { value: 'daily', label: m.auto_kind_daily() },
    { value: 'weekdays', label: m.auto_kind_weekdays() },
    { value: 'weekly', label: m.auto_kind_weekly() },
    { value: 'monthly', label: m.auto_kind_monthly() },
    { value: 'cron', label: m.auto_kind_cron() },
  ]
  const units = [
    { value: 'minute', label: m.auto_minutes() },
    { value: 'hour', label: m.auto_hours() },
    { value: 'day', label: m.auto_days() },
  ]
  const days = ['1', '2', '3', '4', '5', '6', '0'].map((value) => ({
    value,
    label: weekdayName(value),
  }))
  const timed = $derived(!['once', 'every', 'cron'].includes(plan.rhythm))
</script>

<Field label={m.auto_when()}>
  <Select
    options={rhythms}
    bind:value={
      () => plan.rhythm,
      (value) => {
        plan.rhythm = value as Plan['rhythm']
      }
    }
    aria-label={m.auto_when()}
  />
</Field>

{#if plan.rhythm === 'once'}
  <Field label={m.auto_time()}>
    <MomentField bind:value={plan.once} aria-label={m.auto_time()} />
  </Field>
{:else if plan.rhythm === 'every'}
  <Field label={m.auto_interval()}>
    <div class="pair">
      <Input
        type="number"
        bind:value={
          () => String(plan.amount),
          (value) => {
            plan.amount = Math.max(1, Math.round(Number(value)))
          }
        }
        aria-label={m.auto_interval()}
      />
      <Select
        options={units}
        bind:value={plan.unit}
        aria-label={m.auto_unit()}
      />
    </div>
  </Field>
{:else if plan.rhythm === 'cron'}
  <PlainField label={m.auto_kind_cron()} bind:value={plan.expr} />
{/if}

{#if plan.rhythm === 'weekly'}
  <Field label={m.auto_day()}>
    <Select
      options={days}
      bind:value={plan.weekday}
      aria-label={m.auto_day()}
    />
  </Field>
{:else if plan.rhythm === 'monthly'}
  <PlainField
    label={m.auto_day_month()}
    type="number"
    bind:value={
      () => String(plan.day),
      (value) => {
        plan.day = Math.min(31, Math.max(1, Math.round(Number(value))))
      }
    }
  />
{/if}

{#if timed}
  <Field label={m.auto_time()}>
    <MomentField bind:value={plan.time} daily aria-label={m.auto_time()} />
  </Field>
{/if}

{#if timed || plan.rhythm === 'cron'}
  <PlainField
    label={m.auto_zone()}
    placeholder={Intl.DateTimeFormat().resolvedOptions().timeZone}
    bind:value={plan.tz}
  />
{/if}

<style>
  .pair {
    display: grid;
    grid-template-columns: 5rem auto;
    gap: 0.5rem;
  }
</style>
