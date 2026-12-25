<script lang="ts">
  import type { GraphTask, Row } from '#lib/utils/run-graph.js'

  interface Props {
    row: Row
    /**
     * How far from the line of the agent those of subagents begin.
     */
    offset: number
    /**
     * More may come below it.
     */
    open?: boolean
    /**
     * Runs beside something other than a step, such as a remark.
     */
    bare?: boolean
    pointed?: string
    onPoint?: (id: string | undefined) => void
    onOpen?: (task: GraphTask) => void
  }

  let {
    row,
    offset,
    open = false,
    bare = false,
    pointed,
    onPoint,
    onOpen,
  }: Props = $props()

  const step = $derived(bare ? undefined : row.step)
  const tail = $derived(!row.step)

  function laneOf({ lane }: GraphTask): number {
    return lane + offset + 1
  }
</script>

<!-- Stretched to any size, and drawn as thin as every other line. -->
{#snippet curve(
  name: string,
  d: string,
  lane: number,
  task?: GraphTask,
  start = 0,
)}
  <svg
    class="curve {name}"
    viewBox="0 0 1 1"
    preserveAspectRatio="none"
    data-tone={task?.tone}
    style:--lane={lane}
    style:--start={start}
  >
    <path {d} vector-effect="non-scaling-stroke" />
  </svg>
{/snippet}

{#snippet strand(task: GraphTask, part: 'whole' | 'rest' | 'end')}
  <span
    class="strand"
    role="presentation"
    data-part={part}
    data-tone={task.tone}
    data-live={task.live || undefined}
    data-pointed={task.id === pointed || undefined}
    style:--lane={laneOf(task)}
    onpointerenter={() => onPoint?.(task.id)}
    onpointerleave={() => onPoint?.(undefined)}
    onclick={() => onOpen?.(task)}
  ></span>
{/snippet}

<!--
  The part of the graph beside one step. The line of the agent runs down
  the margin, what it did at the same time steps aside from it, and
  subagents leave it and come back.
-->
<span class="lanes" aria-hidden="true" data-tail={tail || undefined}>
  <span
    class="main"
    data-first={(row.first && !bare) || undefined}
    data-last={(row.last && !open && !bare) || undefined}
    data-live={step?.live || (tail && open) || undefined}
  ></span>
  {#each row.passing as task (task.id)}
    {@render strand(task, 'whole')}
  {/each}
  {#if !bare}
    {#each row.leaving as task (task.id)}
      {@render curve(
        'leaves',
        'M1 0C1 .7 0 .3 0 1',
        laneOf(task),
        task,
        step?.beside ? 1 : 0,
      )}
      {@render strand(task, 'rest')}
    {/each}
    {#each row.joining as task (task.id)}
      {#if task.live}
        {@render strand(task, 'end')}
      {:else}
        {@render curve('joins', 'M0 0C0 .7 1 .3 1 1', laneOf(task), task)}
      {/if}
    {/each}
  {/if}
  {#if step}
    {#if step.beside}
      {@render curve('joins out', 'M1 0C1 .7 0 .3 0 1', 1)}
      {@render curve('leaves', 'M0 0C0 .7 1 .3 1 1', 1)}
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
      --gap: 0.75rem;
      --quiet: color-mix(in oklab, var(--ink) 26%, transparent);
      position: absolute;
      inset: 0 auto 0 0;
      width: calc(var(--margin) - 1.125rem);
      pointer-events: none;

      @container pane (width < 40rem) {
        --gap: 0.5rem;
      }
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

      &[data-part='rest'] {
        top: calc(2 * var(--mid));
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
        box-shadow: 0 0 0 1px currentcolor;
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
      right: calc(var(--start) * var(--gap));
      width: calc((var(--lane) - var(--start)) * var(--gap));
      height: var(--mid);
      overflow: visible;
      fill: none;
      stroke: var(--quiet);
      stroke-width: var(--thin);

      &.leaves {
        top: var(--mid);
      }

      &.joins {
        top: 0;
      }

      &[data-tone='crew'] {
        stroke: var(--crew);
      }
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
