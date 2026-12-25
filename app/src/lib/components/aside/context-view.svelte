<script lang="ts">
  import Pause from '@lucide/svelte/icons/pause'
  import Play from '@lucide/svelte/icons/play'

  import Button from '#lib/components/ui/button.svelte'
  import Meter from '#lib/components/ui/meter.svelte'
  import Slider from '#lib/components/ui/slider.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { TurnUsage } from '#lib/types/messages.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { glide, soft } from '#lib/utils/motion.js'
  import { compact, percent, whole } from '#lib/utils/number.js'

  import ContextMap from './context-map.svelte'
  import PathName from './path-name.svelte'

  interface Props {
    /**
     * Begin at this request rather than at the last one.
     */
    requestId?: string
  }

  let { requestId }: Props = $props()

  const FRAME_MS = 700

  const room = getRoom()
  const requests = $derived(
    room()
      .thread.turns.flatMap((turn) => turn.requests)
      .filter(({ graph, usage }) => graph ?? usage),
  )
  const start = $derived(requests.findIndex(({ id }) => id === requestId))

  let chosen = $state<number>()
  let playing = $state(false)

  const last = $derived(requests.length - 1)
  const index = $derived(
    Math.min(last, chosen ?? (start < 0 ? last : start)),
  )
  const request = $derived(requests[index])
  /**
   * A request that is still going on has no numbers yet.
   */
  const usage = $derived(
    requests.slice(0, index + 1).findLast((item) => item.usage)?.usage ??
      undefined,
  )
  const window = $derived(
    requests.slice(0, index + 1).findLast((item) => item.window)?.window,
  )
  const used = $derived(usage?.context_tokens ?? usage?.prompt_tokens)
  const share = $derived(used && window ? used / window : undefined)
  const graphs = $derived(requests.flatMap(({ graph }) => graph ?? []))
  const graph = $derived(
    requests.slice(0, index + 1).findLast((item) => item.graph)?.graph,
  )
  const files = $derived(
    (graph?.nodes ?? []).toSorted((a, b) => b.tokens - a.tokens),
  )
  const facts = $derived(usage ? factsOf(usage) : [])

  function speedOf(usage: TurnUsage): string | undefined {
    const { generation_ms: ms, measured_completion_tokens: count } = usage
    return ms && count
      ? m.context_rate({ count: whole(Math.round(count / (ms / 1000))) })
      : undefined
  }

  function cachedOf(usage: TurnUsage): string | undefined {
    const { cached_tokens: cached, prompt_tokens: prompt } = usage
    return cached && prompt ? percent(cached / prompt) : undefined
  }

  function time(ms: number | undefined): string | undefined {
    return ms ? formatDuration(ms) : undefined
  }

  function factsOf(usage: TurnUsage): [string, string][] {
    const all: [string, string | undefined][] = [
      [m.context_cached(), cachedOf(usage)],
      [m.context_output(), compact(usage.completion_tokens ?? 0)],
      [m.context_first(), time(usage.ttft_ms)],
      [m.context_time(), time(usage.generation_ms)],
      [m.context_speed(), speedOf(usage)],
    ]
    return all.filter((fact): fact is [string, string] => Boolean(fact[1]))
  }

  function play() {
    if (index === last) chosen = 0
    playing = !playing
  }

  $effect(() => {
    if (!playing) return
    const timer = setInterval(() => {
      const next = index + 1
      if (next > last) playing = false
      else chosen = next === last ? undefined : next
    }, FRAME_MS)
    return () => clearInterval(timer)
  })
</script>

<div class="context" {@attach glide}>
  {#if request}
    <section class="fill">
      <p class="total">
        <span class="count">{compact(used ?? 0)}</span>
        {#if window}
          <span class="limit">
            {m.context_of({ limit: compact(window) })}
          </span>
        {/if}
        {#if share !== undefined}
          <span class="ui-fact">{percent(share)}</span>
        {/if}
      </p>
      {#if share !== undefined}
        <Meter value={share} label={m.aside_context()} />
      {/if}
      <dl>
        {#each facts as [name, value] (name)}
          <div>
            <dt>{name}</dt>
            <dd class="ui-fact">{value}</dd>
          </div>
        {/each}
      </dl>
    </section>

    {#if graph && files.length > 0}
      <ContextMap
        {graph}
        {graphs}
        openFile={(path) => room().openFile(path)}
      />
    {/if}

    {#if last > 0}
      <div class="time" transition:soft>
        <Button
          size="sm"
          variant="ghost"
          icon
          aria-label={playing ? m.context_pause() : m.context_play()}
          onclick={play}
        >
          {#if playing}
            <Pause size={14} aria-hidden="true" />
          {:else}
            <Play size={14} aria-hidden="true" />
          {/if}
        </Button>
        <Slider
          value={index}
          min={0}
          max={last}
          aria-label={m.context_step({
            number: index + 1,
            count: requests.length,
          })}
          onValueChange={(value) => {
            playing = false
            chosen = value === last ? undefined : value
          }}
        />
        <span class="ui-fact">{index + 1}/{requests.length}</span>
      </div>
    {/if}

    {#if files.length > 0}
      <section transition:soft {@attach glide}>
        <h3>{m.context_files()}</h3>
        {#each files as file (file.path)}
          <button
            type="button"
            class="file"
            transition:soft
            data-state={file.state}
            onclick={() => room().openFile(file.path)}
          >
            <span class="ui-fact">
              {file.tokens ? compact(file.tokens) : ''}
            </span>
            <PathName path={file.path} folder={room().project} />
          </button>
        {/each}
      </section>
    {/if}
  {:else}
    <p class="ui-empty">{m.context_empty()}</p>
  {/if}
</div>

<style>
  @layer components {
    .context {
      display: flex;
      flex: 1;
      flex-direction: column;
      gap: var(--space-4);
      padding: 0.25rem 1rem 2rem;
      overflow-y: auto;
    }

    .fill {
      --meter-width: 100%;
      display: grid;
      gap: var(--space-3);
    }

    .total {
      display: flex;
      gap: 0.375rem;
      align-items: baseline;

      & > .ui-fact {
        margin-inline-start: auto;
      }
    }

    .count {
      font-size: 1.5rem;
      font-weight: 650;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.02em;
      line-height: 2rem;
    }

    .limit {
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    dl {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 0.25rem 1.5rem;
      margin: 0;
      font-size: var(--text-sm);

      & > div {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
      }
    }

    dt {
      color: var(--ink-3);
    }

    dd {
      margin: 0;
      color: var(--ink-2);
    }

    .time {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: var(--space-2);
      align-items: center;
    }

    h3 {
      padding-block-end: 0.25rem;
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-3);
    }

    .file {
      display: grid;
      grid-template-columns: 2.75rem minmax(0, 1fr);
      gap: 0.75rem;
      align-items: center;
      width: calc(100% + 1rem);
      min-height: var(--row);
      padding-inline: 0.5rem;
      margin-inline: -0.5rem;
      border-radius: var(--radius-md);
      text-align: start;
      cursor: default;

      & > .ui-fact {
        text-align: end;
      }

      &:hover {
        background: var(--hover);
      }

      &[data-state='discovered'] {
        color: var(--ink-3);
      }
    }
  }
</style>
