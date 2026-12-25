<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity'

  import { m } from '#lib/paraglide/messages.js'
  import { compact, percent } from '#lib/utils/number.js'
  import { shortDate } from '#lib/utils/time.js'
  import { scaleFor, type Series, sumOf } from '#lib/utils/usage.js'

  interface Props {
    dates: readonly number[]
    series: readonly Series[]
    label: string
  }

  let { dates, series, label }: Props = $props()

  const hidden = new SvelteSet<string>()
  let looked = $state<number>()

  const last = $derived(dates.length - 1)
  const seen = $derived(series.filter(({ id }) => !hidden.has(id)))
  const totals = $derived(
    dates.map((_, index) => sumOf(seen, ({ values }) => values[index])),
  )
  const most = $derived(Math.max(...totals))
  const lines = $derived(scaleFor(Math.max(1, most)))
  const top = $derived(lines.at(-1) ?? 1)
  const whole = $derived(sumOf(totals, (total) => total))
  const peak = $derived(most > 0 ? totals.indexOf(most) : -1)
  const at = $derived(looked === undefined ? undefined : dates[looked])
  const sum = $derived(looked === undefined ? whole : (totals[looked] ?? 0))

  function amountOf({ values }: Series): number {
    return looked === undefined
      ? sumOf(values, (value) => value)
      : (values[looked] ?? 0)
  }

  /**
   * One is always left to look at.
   */
  function toggle(id: string) {
    if (hidden.has(id)) hidden.delete(id)
    else if (seen.length > 1) hidden.add(id)
  }

  const KEYS: Record<string, (from: number) => number> = {
    ArrowLeft: (from) => from - 1,
    ArrowRight: (from) => from + 1,
    Home: () => 0,
    End: () => last,
  }

  function look(index: number) {
    looked = Math.min(last, Math.max(0, index))
  }

  function handleKeydown(event: KeyboardEvent) {
    const move = KEYS[event.key]
    if (!move) return
    event.preventDefault()
    look(move(looked ?? last))
  }

  function handleMove(
    event: PointerEvent & { currentTarget: HTMLElement },
  ) {
    const { left, width } = event.currentTarget.getBoundingClientRect()
    look(Math.floor(((event.clientX - left) / width) * dates.length))
  }

  function leave() {
    looked = undefined
  }

  function say(index: number): string {
    const parts = seen
      .filter(({ values }) => (values[index] ?? 0) > 0)
      .map(({ name, values }) => `${name} ${compact(values[index] ?? 0)}`)
    return [
      `${shortDate(dates[index] ?? 0)}: ${compact(totals[index] ?? 0)}`,
      ...parts,
    ].join(', ')
  }
</script>

<!--
  Every day in its parts. The list below says how much each of them is, over
  all days or on the one that is looked at.
-->
<figure>
  <figcaption aria-hidden="true">
    <span class="sum">{compact(sum)}</span>
    <span>
      {at === undefined ? m.usage_in_month() : shortDate(at)}
    </span>
  </figcaption>
  <div class="plot">
    {#each lines as line (line)}
      <span class="grid" style:bottom="{(line / top) * 100}%">
        <span class="ui-fact">{compact(line)}</span>
      </span>
    {/each}
    <div
      class="days"
      data-looked={looked === undefined ? undefined : ''}
      role="slider"
      tabindex="0"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={last}
      aria-valuenow={looked ?? last}
      aria-valuetext={say(looked ?? last)}
      onkeydown={handleKeydown}
      onpointermove={handleMove}
      onpointerleave={leave}
      onblur={leave}
    >
      {#each dates as date, index (date)}
        <div
          class="day"
          data-looked={index === looked || undefined}
          style:--nth={index}
        >
          {#each series as { id, color, values } (id)}
            {const share = $derived(
              hidden.has(id) ? 0 : (values[index] ?? 0) / top,
            )}
            <span
              class="part"
              data-none={share === 0 || undefined}
              style:height="{share * 100}%"
              style:--color={color}
            ></span>
          {/each}
        </div>
      {/each}
    </div>
  </div>
  <div class="dates ui-fact" aria-hidden="true">
    <span>{shortDate(dates[0] ?? 0)}</span>
    {#if peak > 3 && peak < last - 3}
      <span
        class="peak"
        style:left="{((peak + 0.5) / dates.length) * 100}%"
      >
        {shortDate(dates[peak] ?? 0)}
      </span>
    {/if}
    <span>{shortDate(dates.at(-1) ?? 0)}</span>
  </div>
  <ul>
    {#each series as item (item.id)}
      {const amount = $derived(amountOf(item))}
      <li>
        <button
          type="button"
          aria-pressed={!hidden.has(item.id)}
          onclick={() => toggle(item.id)}
        >
          <span class="chip" style:--color={item.color}></span>
          <span class="name">{item.name}</span>
          <span class="amount">{compact(amount)}</span>
          <span class="share">
            {percent(hidden.has(item.id) ? 0 : amount / Math.max(1, sum))}
          </span>
        </button>
      </li>
    {/each}
  </ul>
</figure>

<style>
  @layer components {
    figure {
      margin: 0;
    }

    figcaption {
      display: flex;
      gap: 0.5rem;
      align-items: baseline;
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    .sum {
      font-size: 1.25rem;
      font-weight: 650;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.02em;
      color: var(--ink);
    }

    .plot {
      position: relative;
      height: 13rem;
      margin-block-start: 1.25rem;
      padding-inline-end: 2.75rem;
      border-block-end: 1px solid var(--faint);
    }

    .grid {
      position: absolute;
      inset-inline: 0;
      height: 1px;
      background: var(--line);

      & > span {
        position: absolute;
        right: 0;
        bottom: 1px;
      }
    }

    .days {
      position: relative;
      display: flex;
      height: 100%;
      touch-action: pan-y;
      outline-offset: 0.25rem;
    }

    .day {
      display: flex;
      flex: 1;
      flex-direction: column-reverse;
      gap: 2px;
      min-width: 0;
      padding-inline: 1.5px;
      transform-origin: bottom;
      transition: opacity var(--time-tint) linear;
      animation: rise 320ms var(--glide) backwards;
      animation-delay: calc(var(--nth) * 7ms);

      .days[data-looked] > &:not([data-looked]) {
        opacity: 0.35;
      }
    }

    .part {
      flex: none;
      width: 100%;
      max-width: 1.25rem;
      min-height: 2px;
      margin-inline: auto;
      background: var(--color);
      transition: height var(--time-settle) var(--glide);

      &[data-none] {
        display: none;
      }

      /* The last one that is there is the top. */
      &:not([data-none]):not(:has(~ .part:not([data-none]))) {
        border-radius: 4px 4px 0 0;
      }
    }

    .dates {
      position: relative;
      display: flex;
      justify-content: space-between;
      margin-inline-end: 2.75rem;
      padding-block-start: 0.375rem;
    }

    .peak {
      position: absolute;
      color: var(--ink);
      translate: -50% 0;
    }

    ul {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(17rem, 1fr));
      column-gap: 1.5rem;
      margin: 0.75rem -0.5rem 0;
      padding: 0;
      list-style: none;
    }

    button {
      display: flex;
      gap: 0.5rem;
      align-items: center;
      width: 100%;
      min-height: var(--row);
      padding-inline: 0.5rem;
      border-radius: var(--radius-md);
      font-size: var(--text-sm);
      text-align: start;
      cursor: default;
      transition: opacity var(--time-tint) linear;

      &:hover {
        background: var(--hover);
      }

      &[aria-pressed='false'] {
        opacity: 0.45;
      }
    }

    .chip {
      flex: none;
      width: 10px;
      height: 10px;
      border-radius: 3px;
      background: var(--color);

      [aria-pressed='false'] > & {
        background: none;
        box-shadow: inset 0 0 0 1.5px var(--color);
      }
    }

    .name {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .amount,
    .share {
      font-variant-numeric: tabular-nums;
    }

    .share {
      width: 2.75rem;
      text-align: end;
      color: var(--ink-3);
    }

    @keyframes rise {
      from {
        transform: scaleY(0);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .day {
        animation: none;
      }

      .part {
        transition: none;
      }
    }
  }
</style>
