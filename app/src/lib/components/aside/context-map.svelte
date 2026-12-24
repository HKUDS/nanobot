<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import type { ContextGraph } from '#lib/types/messages.js'
  import { layOut, mergeGraphs } from '#lib/utils/map-layout.js'
  import { compact } from '#lib/utils/number.js'
  import { fileName } from '#lib/utils/path.js'

  interface Props {
    /**
     * What is in the context now.
     */
    graph: ContextGraph
    /**
     * All that ever was, so nothing moves from one to the next.
     */
    graphs: readonly ContextGraph[]
    openFile: (path: string) => void
  }

  let { graph, graphs, openFile }: Props = $props()

  const EDGE = 34
  /**
   * With more files than this, names appear only when pointed at.
   */
  const NAMED = 14

  let pointed = $state<string>()

  const whole = $derived(mergeGraphs(graphs))
  const places = $derived(layOut(whole))
  const now = $derived(
    new Map(graph.nodes.map((node) => [node.path, node])),
  )
  const box = $derived.by(() => {
    const all = [...places.values()]
    const left = Math.min(...all.map(({ x }) => x)) - EDGE
    const top = Math.min(...all.map(({ y }) => y)) - EDGE
    const width = Math.max(...all.map(({ x }) => x)) + EDGE - left
    const height = Math.max(...all.map(({ y }) => y)) + EDGE - top
    // A single file must not fill the whole map.
    const wide = Math.max(width, 260)
    const high = Math.max(height, 150)
    return [
      left - (wide - width) / 2,
      top - (high - height) / 2,
      wide,
      high,
    ].join(' ')
  })
  const links = $derived(
    whole.edges.flatMap(({ source, target }) => {
      const from = places.get(source)
      const to = places.get(target)
      if (!from || !to) return []
      const shown = now.has(source) && now.has(target)
      const lit = pointed === source || pointed === target
      return [{ id: `${source}\n${target}`, from, to, shown, lit }]
    }),
  )

  function radius(tokens: number): number {
    return Math.min(15, 4 + Math.sqrt(tokens) / 7)
  }

  function describe(path: string): string {
    const tokens = now.get(path)?.tokens
    return tokens ? `${path} · ${compact(tokens)}` : path
  }
</script>

<!-- The lists below say the same, so this is only for the eye. -->
<svg
  class="map"
  viewBox={box}
  role="img"
  aria-label={m.context_map()}
  data-named={whole.nodes.length <= NAMED || undefined}
>
  {#each links as { id, from, to, shown, lit } (id)}
    <line
      x1={from.x}
      y1={from.y}
      x2={to.x}
      y2={to.y}
      data-shown={shown || undefined}
      data-lit={lit || undefined}
    />
  {/each}
  {#each whole.nodes as { path, tokens } (path)}
    {const place = $derived(places.get(path))}
    {const node = $derived(now.get(path))}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <g
      transform="translate({place?.x ?? 0} {place?.y ?? 0})"
      data-shown={node !== undefined || undefined}
      data-state={node?.state}
      onclick={() => openFile(path)}
      onpointerenter={() => (pointed = path)}
      onpointerleave={() => (pointed = undefined)}
    >
      <title>{describe(path)}</title>
      <circle class="reach" r="18" />
      <circle class="dot" r={radius(node?.tokens ?? tokens)} />
      <text y={radius(node?.tokens ?? tokens) + 11}>{fileName(path)}</text>
    </g>
  {/each}
</svg>

<style>
  @layer components {
    .map {
      flex-shrink: 0;
      width: 100%;
      max-height: 20rem;
      border-radius: var(--radius-lg);
      background: var(--well);
      user-select: none;
    }

    line {
      stroke: var(--faint);
      stroke-width: 1;
      opacity: 0;
      transition:
        opacity 260ms linear,
        stroke 100ms linear;

      &[data-shown] {
        opacity: 1;
      }

      &[data-lit] {
        stroke: var(--ink-2);
      }
    }

    g {
      opacity: 0;
      filter: blur(4px);
      pointer-events: none;
      transition:
        opacity 260ms linear,
        filter 260ms linear;

      &[data-shown] {
        opacity: 1;
        filter: none;
        pointer-events: auto;
      }
    }

    .reach {
      fill: transparent;
    }

    .dot {
      fill: var(--ink-2);
      transition:
        r var(--time-move) var(--glide),
        fill var(--time-tint) linear;

      g[data-state='discovered'] > & {
        fill: var(--plane);
        stroke: var(--ink-3);
        stroke-width: 1.25;
      }

      g:hover > & {
        fill: var(--ink);
      }
    }

    text {
      font-size: 9px;
      text-anchor: middle;
      fill: var(--ink-2);
      opacity: 0;
      transition: opacity var(--time-tint) linear;

      .map[data-named] &,
      g:hover > & {
        opacity: 1;
      }
    }
  }
</style>
