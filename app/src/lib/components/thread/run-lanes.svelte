<script lang="ts">
  import type { GraphTask, Row } from '#lib/utils/run-graph.js'

  interface Props {
    row: Row
    /**
     * How far from the line of the agent those of subagents begin.
     */
    offset: number
    /**
     * How many lines there have to be room for.
     */
    lanes: number
    /**
     * More may come below it.
     */
    open?: boolean
    pointed?: string
    onPoint?: (id: string | undefined) => void
    onOpen?: (task: GraphTask) => void
  }

  let {
    row,
    offset,
    lanes,
    open = false,
    pointed,
    onPoint,
    onOpen,
  }: Props = $props()

  /**
   * From the line of the agent to another one, and back to it.
   */
  const AWAY = 'M1 0C1 .7 0 .3 0 1'
  const BACK = 'M0 0C0 .7 1 .3 1 1'

  const step = $derived(row.step)
  const tail = $derived(!row.step)
  const leaves = $derived(row.leaving.length > 0)

  function laneOf({ lane }: GraphTask): number {
    return lane + offset + 1
  }

  /**
   * What a subagent has is one thing to point at, wherever along its line.
   */
  function touch(task: GraphTask) {
    return {
      role: 'presentation',
      onpointerenter: () => onPoint?.(task.id),
      onpointerleave: () => onPoint?.(undefined),
      onclick: () => onOpen?.(task),
    }
  }
</script>

<!-- Stretched to any size, and drawn as thin as every other line. -->
{#snippet curve(name: string, d: string, lane: number, task?: GraphTask)}
  <svg
    class="curve {name}"
    viewBox="0 0 1 1"
    preserveAspectRatio="none"
    data-tone={task?.tone}
    data-pointed={(task && task.id === pointed) || undefined}
    style:--lane={lane}
    style:--crew={task?.hue}
  >
    <path class="ink" {d} vector-effect="non-scaling-stroke" />
    {#if task}
      <path
        {...touch(task)}
        class="hit"
        {d}
        vector-effect="non-scaling-stroke"
      />
    {/if}
  </svg>
{/snippet}

{#snippet strand(task: GraphTask, part: 'whole' | 'rest' | 'end')}
  <span
    {...touch(task)}
    class="strand"
    data-part={part}
    data-tone={task.tone}
    data-live={task.live || undefined}
    data-pointed={task.id === pointed || undefined}
    style:--lane={laneOf(task)}
    style:--crew={task.hue}
  ></span>
{/snippet}

<!--
  The part of the graph beside one step. The line of the agent runs down
  the margin, what it did at the same time steps aside from it, and
  subagents leave it and come back.
-->
<span
  class="lanes"
  aria-hidden="true"
  data-tail={tail || undefined}
  style:--lanes={Math.max(1, lanes)}
>
  <span
    class="main"
    data-first={(row.first && !leaves) || undefined}
    data-last={(row.last && !open) || undefined}
    data-live={step?.live || (tail && open) || undefined}
  ></span>
  {#each row.passing as task (task.id)}
    {@render strand(task, 'whole')}
  {/each}
  {#each row.joining as task (task.id)}
    {#if task.live}
      {@render strand(task, 'end')}
    {:else}
      {@render curve('joins', BACK, laneOf(task), task)}
    {/if}
  {/each}
  {#each row.leaving as task (task.id)}
    {@render curve('joins', AWAY, laneOf(task), task)}
    {@render strand(task, 'rest')}
    <span
      {...touch(task)}
      class="node"
      data-shape="dot"
      data-tone={task.tone}
      data-pointed={task.id === pointed || undefined}
      style:--lane={laneOf(task)}
      style:--crew={task.hue}
    ></span>
  {/each}
  {#if step && !(step.sends && leaves)}
    {#if step.beside}
      {@render curve('joins', AWAY, 1)}
      {@render curve('leaves', BACK, 1)}
    {/if}
    <span
      class="node"
      data-shape={step.shape}
      data-tone={step.tone}
      data-live={step.live || undefined}
      data-pointed={step.id === pointed || undefined}
      style:--lane={step.beside ? 1 : 0}
    ></span>
  {/if}
</span>

<style>
  @layer components {
    /* Its right edge is the line of the agent, and lanes count from there. */
    .lanes {
      --mid: 0.8125rem;
      --thin: 1.5px;
      /* The more there are, the closer they run. */
      --gap: min(0.75rem, (100% - 0.375rem) / var(--lanes));
      --quiet: color-mix(in oklab, var(--ink) 26%, transparent);
      position: absolute;
      inset: 0 auto 0 0;
      width: calc(var(--margin) - 1.125rem);
      pointer-events: none;
    }

    .main,
    .strand {
      position: absolute;
      inset-block: 0;
      right: calc(var(--lane, 0) * var(--gap) - var(--thin) / 2);
      width: var(--thin);
    }

    .main {
      overflow: hidden;
      background: var(--quiet);
      transform-origin: top;
      animation: grow 320ms var(--glide) backwards;

      &[data-first] {
        top: var(--mid);
      }

      &[data-last] {
        bottom: auto;
        height: var(--mid);
      }

      &[data-first][data-last] {
        height: 0;
      }

      /* What goes on runs down the line, towards what comes next. */
      &[data-live]::after {
        position: absolute;
        inset: 0;
        min-height: 2rem;
        content: '';
        background: linear-gradient(transparent, var(--ember), transparent);
        animation: run 1.5s linear infinite;
      }

      .lanes[data-tail] > & {
        mask-image: linear-gradient(black, transparent);
      }
    }

    .strand {
      background: currentcolor;
      color: var(--crew);
      cursor: default;
      pointer-events: auto;
      animation: grow 320ms var(--glide) backwards;
      transform-origin: top;
      transition: box-shadow var(--time-tint) linear;

      &[data-part='rest'] {
        top: var(--mid);
      }

      /* A light runs down the line for as long as it goes on. */
      &[data-live] {
        background: linear-gradient(
            transparent,
            color-mix(in oklab, currentcolor 35%, var(--ink)),
            transparent
          )
          0 0 / 100% 1.5rem no-repeat currentcolor;
        animation: flow 1.5s linear infinite;
      }

      &[data-part='end'] {
        bottom: 50%;
      }

      /* Easier to hit than to see. */
      &::before {
        position: absolute;
        inset: 0 -4px;
        content: '';
      }

      &[data-pointed] {
        box-shadow: 0 0 0 0.75px currentcolor;
      }

      &[data-part='end']::after {
        position: absolute;
        bottom: -4px;
        left: 50%;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: currentcolor;
        content: '';
        translate: -50% 0;
        animation: beat 1.5s ease-in-out infinite;
      }
    }

    .curve {
      position: absolute;
      right: 0;
      width: calc(var(--lane) * var(--gap));
      height: var(--mid);
      overflow: visible;
      fill: none;
      stroke: var(--quiet);
      stroke-width: var(--thin);
      transition: stroke-width var(--time-tint) linear;

      &.leaves {
        top: var(--mid);
      }

      &.joins {
        top: 0;
      }

      &[data-tone='crew'] {
        stroke: var(--crew);
      }

      /* As thick as the rest of the line then is. */
      &[data-pointed] {
        stroke-width: calc(var(--thin) + 1.5px);
      }
    }

    .hit {
      stroke: transparent;
      stroke-width: 10px;
      pointer-events: stroke;
    }

    :is(.strand, .curve)[data-tone='failed'] {
      stroke: var(--danger);
      color: var(--danger);
    }

    .node {
      --size: 7px;
      position: absolute;
      top: calc(var(--mid) - var(--size) / 2);
      right: calc(var(--lane) * var(--gap) - var(--size) / 2);
      width: var(--size);
      height: var(--size);
      border-radius: 50%;
      background: currentcolor;
      color: var(--ink-3);
      animation: land 320ms var(--glide) backwards;
      transition:
        scale var(--time-move) var(--glide),
        color 200ms linear;

      &[data-shape='ring'] {
        --size: 9px;
        border: var(--thin) solid currentcolor;
        background: var(--plane);
      }

      &[data-shape='diamond'] {
        border-radius: 1.5px;
        rotate: 45deg;
      }

      &[data-tone='change'] {
        color: var(--ember);
      }

      &[data-tone='crew'] {
        color: var(--crew);
      }

      &:is([data-tone='crew'], [role]) {
        pointer-events: auto;
      }

      &[data-tone='failed'] {
        color: var(--danger);
      }

      &[data-live] {
        color: var(--ember);

        &::after {
          position: absolute;
          inset: -4px;
          border-radius: inherit;
          background: currentcolor;
          content: '';
          opacity: 0.3;
          animation: beat 1.5s ease-in-out infinite;
        }
      }

      &[data-pointed] {
        scale: 1.4;
      }
    }

    @keyframes grow {
      from {
        scale: 1 0;
      }
    }

    @keyframes flow {
      from {
        background-position-y: -1.5rem;
      }

      to {
        background-position-y: calc(100% + 1.5rem);
      }
    }

    @keyframes land {
      from {
        opacity: 0;
        scale: 0.2;
      }
    }

    @keyframes run {
      from {
        translate: 0 -100%;
      }

      to {
        translate: 0 100%;
      }
    }

    @keyframes beat {
      50% {
        opacity: 0.12;
        scale: 1.35;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .lanes :is(span, svg),
      .lanes span::after {
        animation: none !important;
      }
    }
  }
</style>
