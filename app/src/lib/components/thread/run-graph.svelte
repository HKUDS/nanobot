<script lang="ts">
  import type {
    GraphStep,
    GraphTask,
    RunGraph,
  } from '#lib/utils/run-graph.js'

  interface Props {
    graph: RunGraph
    /**
     * It goes on, though nothing may be running right now.
     */
    live?: boolean
    /**
     * It was stopped before it was done.
     */
    stopped?: boolean
    pointed?: string
    onPoint: (id: string | undefined) => void
    onOpen: (mark: GraphStep | GraphTask) => void
  }

  let {
    graph,
    live = false,
    stopped = false,
    pointed,
    onPoint,
    onOpen,
  }: Props = $props()

  /**
   * Pixels. The more there are, the closer they stand.
   */
  const WIDEST = 216
  const GAP = { most: 13, least: 3 }
  const EDGE = 6
  const LINE = 9
  const ASIDE = 5.5
  const LANE = 5

  const count = $derived(graph.steps.length)
  const gap = $derived(
    Math.min(GAP.most, Math.max(GAP.least, WIDEST / Math.max(1, count))),
  )
  const size = $derived(Math.min(1, Math.max(0.5, gap / 8)))
  const lanes = $derived(
    Math.max(0, ...graph.tasks.map(({ lane }) => lane + 1)),
  )
  const beyond = $derived(graph.tasks.some(({ to }) => to === undefined))
  const end = $derived(atOf(Math.max(0, count - 1)))
  /**
   * Past the last one, for what is still to come.
   */
  const tail = $derived(live || beyond || stopped ? GAP.most : 0)
  const width = $derived(end + tail + EDGE)
  const height = $derived(LINE + Math.max(EDGE, lanes * LANE + EDGE - 1))

  function atOf(index: number): number {
    return EDGE + index * gap
  }

  function depthOf({ lane }: GraphTask): number {
    return LINE + (lane + 1) * LANE + 1
  }

  function pathOf(task: GraphTask): string {
    const from = Math.max(0, atOf(task.from))
    const to = task.to === undefined ? end + tail : atOf(task.to)
    const y = depthOf(task)
    const bend = Math.min(GAP.most * 0.7, (to - from) / 2)
    const down =
      task.from < 0
        ? `M0 ${y}`
        : `M${from} ${LINE}C${from + bend / 2} ${LINE} ${from + bend / 2} ${y} ${from + bend} ${y}`
    if (task.live || task.onward) return `${down}H${to}`
    return `${down}H${to - bend}C${to - bend / 2} ${y} ${to - bend / 2} ${LINE} ${to} ${LINE}`
  }

  /**
   * Of the steps the nearest, or below their line the subagent there.
   */
  function markAt({ offsetX, offsetY }: MouseEvent) {
    const index = Math.round((offsetX - EDGE) / gap)
    const below = offsetY > LINE + LANE / 2
    const task =
      below &&
      graph.tasks.find(
        ({ from, to = Infinity }) => from <= index && index <= to,
      )
    return task || graph.steps[Math.min(count - 1, Math.max(0, index))]
  }

  function handleClick(event: MouseEvent) {
    const mark = markAt(event)
    if (!mark) return
    event.stopPropagation()
    onOpen(mark)
  }
</script>

<!--
  The same graph as beside the steps, laid on its side and small enough for
  one line. The steps say it in words, so this is only for the eye.
-->
<svg
  class="graph"
  {width}
  {height}
  viewBox="0 0 {width} {height}"
  style:--size={size}
  aria-hidden="true"
  onpointermove={(event) => onPoint(markAt(event)?.id)}
  onpointerleave={() => onPoint(undefined)}
  onclick={handleClick}
>
  <rect
    class="line"
    x={EDGE}
    y={LINE - 0.75}
    height="1.5"
    style:width="{end - EDGE + (live || stopped ? tail : 0)}px"
  />
  {#if live}
    <rect class="spark" x={end} y={LINE - 0.75} width={tail} height="1.5" />
  {/if}
  {#each graph.tasks as task (task.id)}
    <path
      class="branch"
      d={pathOf(task)}
      data-tone={task.tone}
      data-pointed={task.id === pointed || undefined}
    />
    {#if task.live}
      <circle
        class="far"
        cx={end + tail}
        cy={depthOf(task)}
        r="2.25"
        data-tone={task.tone}
      />
    {/if}
  {/each}
  {#each graph.steps as step, index (step.id)}
    {#if step.beside}
      <path
        class="aside"
        d="M{atOf(index) - gap * 0.7} {LINE}Q{atOf(index)} {LINE -
        2 * ASIDE} {atOf(index) + gap * 0.7} {LINE}"
      />
    {/if}
    <g
      class="mark"
      style:translate="{atOf(index)}px {LINE - (step.beside ? ASIDE : 0)}px"
    >
      <g
        class="node"
        data-shape={step.shape}
        data-tone={step.tone}
        data-live={step.live || undefined}
        data-pointed={step.id === pointed || undefined}
      >
        {#if step.live}<circle class="halo" r="5" />{/if}
        {#if step.shape === 'diamond'}
          <rect x="-2.5" y="-2.5" width="5" height="5" rx="0.75" />
        {:else}
          <circle r={step.shape === 'ring' ? 2.75 : 2.5} />
        {/if}
      </g>
    </g>
  {/each}
  {#if stopped}
    <rect
      class="stop"
      x={end + tail - 1}
      y={LINE - 4}
      width="2"
      height="8"
    />
  {/if}
</svg>

<style>
  @layer components {
    .graph {
      --quiet: color-mix(in oklab, var(--ink) 26%, transparent);
      display: block;
      flex: none;
      overflow: visible;
      transition: width var(--time-settle) var(--glide);
    }

    .line {
      fill: var(--quiet);
      transition: width var(--time-settle) var(--glide);
    }

    .aside,
    .branch {
      fill: none;
      stroke: var(--quiet);
      stroke-width: 1.5;
      stroke-linecap: round;
    }

    .branch {
      stroke: var(--crew);

      &[data-pointed] {
        stroke-width: 2.5;
      }
    }

    .far,
    .halo {
      transform-box: fill-box;
      transform-origin: center;
    }

    .far {
      fill: var(--crew);
      animation: beat 1.5s ease-in-out infinite;
    }

    .branch[data-tone='failed'] {
      stroke: var(--danger);
    }

    .far[data-tone='failed'] {
      fill: var(--danger);
    }

    .mark {
      transition: translate var(--time-settle) var(--glide);
    }

    .node {
      color: var(--ink-3);
      fill: currentcolor;
      scale: var(--size);
      animation: land 320ms var(--glide) backwards;
      transition: scale var(--time-move) var(--glide);

      &[data-shape='ring'] > :not(.halo) {
        fill: var(--plane);
        stroke: currentcolor;
        stroke-width: 1.5;
      }

      &[data-shape='diamond'] > rect {
        rotate: 45deg;
      }

      &[data-tone='change'] {
        color: var(--ember);
      }

      &[data-tone='failed'] {
        color: var(--danger);
      }

      &[data-live] {
        color: var(--ember);
      }

      &[data-pointed] {
        scale: 1.45;
      }
    }

    .halo {
      opacity: 0.3;
      animation: beat 1.5s ease-in-out infinite;
    }

    /* A light that leaves the last step, for as long as more is to come. */
    .spark {
      fill: var(--ember);
      transform-box: fill-box;
      transform-origin: left;
      animation: spark 1.5s var(--glide) infinite;
    }

    .stop {
      fill: var(--ink-3);
    }

    @keyframes land {
      from {
        opacity: 0;
        scale: 0.2;
      }
    }

    @keyframes beat {
      50% {
        opacity: 0.12;
        scale: 1.35;
      }
    }

    @keyframes spark {
      from {
        scale: 0 1;
      }

      60% {
        opacity: 1;
        scale: 1 1;
      }

      to {
        opacity: 0;
        scale: 1 1;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .graph * {
        animation: none;
        transition: none;
      }
    }
  }
</style>
