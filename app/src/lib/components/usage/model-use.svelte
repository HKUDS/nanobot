<script lang="ts">
  import ProviderMark from '#lib/components/models/provider-mark.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { compact, percent, whole } from '#lib/utils/number.js'
  import type { ModelUse } from '#lib/utils/usage.js'

  interface Props {
    use: ModelUse
    /**
     * Its colour in the chart.
     */
    color: string
    /**
     * That of the one used the most, to draw the others next to it.
     */
    most: number
    all: number
    source: string
  }

  let { use, color, most, all, source }: Props = $props()

  const cached = $derived(
    use.cache_read_observed_input_tokens > 0
      ? use.cache_read_tokens / use.cache_read_observed_input_tokens
      : undefined,
  )
  const facts = $derived(
    [
      m.usage_requests({ count: whole(use.requests) }),
      cached !== undefined &&
        `${m.usage_cached()} ${percent(Math.min(1, cached))}`,
      use.generation_ms > 0 &&
        m.usage_speed({
          speed: whole(
            Math.round(
              (use.measured_output_tokens * 1000) / use.generation_ms,
            ),
          ),
        }),
      use.timed_requests > 0 &&
        m.usage_first_word({
          seconds: (use.ttft_ms / use.timed_requests / 1000).toFixed(1),
        }),
    ].filter((fact) => fact !== false),
  )
</script>

<li>
  <ProviderMark name={use.provider} label={source} size={32} />
  <div class="what">
    <p class="name">
      <span>{use.model}</span>
      <span class="amount">{compact(use.total_tokens)}</span>
      <span class="share">
        {percent(use.total_tokens / Math.max(1, all))}
      </span>
    </p>
    <span
      class="bar"
      style:--share={use.total_tokens / Math.max(1, most)}
      style:--color={color}
    ></span>
    <p class="facts">{facts.join(' · ')}</p>
  </div>
</li>

<style>
  @layer components {
    li {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 0.875rem;
      align-items: start;
      padding-block: 0.625rem;
    }

    .name {
      display: flex;
      gap: 0.5rem;
      align-items: baseline;
      font-size: var(--text-md);
      line-height: var(--line-sm);

      & > :first-child {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        font-weight: 550;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .amount {
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }

    .share {
      width: 2.75rem;
      font-size: var(--text-sm);
      font-variant-numeric: tabular-nums;
      text-align: end;
      color: var(--ink-3);
    }

    .bar {
      display: block;
      width: max(3px, calc(var(--share) * 100%));
      height: 6px;
      margin-block: 0.25rem 0.375rem;
      border-radius: 0 3px 3px 0;
      background: var(--color);
      transform-origin: left;
      animation: draw 420ms var(--glide) backwards;
    }

    .facts {
      font-size: var(--text-xs);
      line-height: var(--line-xs);
      color: var(--ink-3);
    }

    @keyframes draw {
      from {
        transform: scaleX(0);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .bar {
        animation: none;
      }
    }
  }
</style>
