<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { compact, whole } from '#lib/utils/number.js'

  interface Props {
    /**
     * One number for each week, up to this one.
     */
    values: readonly number[]
  }

  let { values }: Props = $props()

  let looked = $state<number>()

  const last = $derived(values.length - 1)
  const at = $derived(looked ?? last)
  const most = $derived(Math.max(1, ...values))

  function look(event: PointerEvent & { currentTarget: HTMLElement }) {
    const { left, width } = event.currentTarget.getBoundingClientRect()
    const index = ((event.clientX - left) / width) * values.length
    looked = Math.min(last, Math.max(0, Math.floor(index)))
  }

  function when(index: number): string {
    return index === last
      ? m.skills_week_now()
      : m.skills_week_ago({ count: last - index })
  }
</script>

<!-- How many took it up, week by week. -->
<figure class="ui-enter">
  <figcaption>
    <span>{m.skills_weeks()}</span>
    <span class="ui-fact">{compact(values[at] ?? 0)} {when(at)}</span>
  </figcaption>
  <div
    class="weeks"
    role="img"
    aria-label={values.map(whole).join(', ')}
    onpointermove={look}
    onpointerleave={() => {
      looked = undefined
    }}
  >
    {#each values as value, index (index)}
      <span
        class="week"
        data-looked={index === at || undefined}
        style:--share={value / most}
      ></span>
    {/each}
  </div>
</figure>

<style>
  @layer components {
    figure {
      padding-block: 0.75rem;
    }

    figcaption {
      display: flex;
      justify-content: space-between;
      margin-block-end: 0.75rem;
    }

    .weeks {
      display: flex;
      height: 4rem;
    }

    .week {
      position: relative;
      flex: 1;

      /* The whole height can be pointed at, and only the bar is drawn. */
      &::before {
        position: absolute;
        inset: auto 1px 0;
        height: max(2px, calc(var(--share) * 100%));
        content: '';
        background: var(--chart-rest);
        border-radius: 3px 3px 0 0;
        transition: background-color var(--time-tint);
      }

      &[data-looked]::before {
        background: var(--ink-2);
      }
    }
  }
</style>
