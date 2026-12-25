<script lang="ts">
  import type { Mark, RunMap } from '#lib/utils/run-map.js'

  interface Props {
    map: RunMap
    /**
     * Only its shape, to tell one answer from another.
     */
    small?: boolean
    /**
     * The one looked at, here or in the list of steps.
     */
    pointed?: string
    onPoint?: (id: string | undefined) => void
    onOpen?: (mark: Mark) => void
  }

  let { map, small = false, pointed, onPoint, onOpen }: Props = $props()

  /**
   * Pixels. Further from a stripe than this, none is meant.
   */
  const REACH = 14

  const marks = $derived([...map.steps, ...map.tasks])

  function away(at: number, from: number, to: number): number {
    return Math.max(from - at, at - to, 0)
  }

  /**
   * The nearest one, as the short ones are hard to hit.
   */
  function markAt({
    clientX,
    clientY,
    currentTarget,
  }: PointerEvent | MouseEvent) {
    const area = currentTarget as HTMLElement
    let nearest: Mark | undefined
    let least = REACH
    for (const node of area.querySelectorAll<HTMLElement>('[data-mark]')) {
      const box = node.getBoundingClientRect()
      const distance = Math.hypot(
        away(clientX, box.left, box.right),
        away(clientY, box.top, box.bottom),
      )
      if (distance < least) {
        least = distance
        nearest = marks.find(({ id }) => id === node.dataset.mark)
      }
    }
    return nearest
  }

  function handleClick(event: MouseEvent) {
    const mark = markAt(event)
    if (mark) onOpen?.(mark)
  }
</script>

{#snippet stripe(mark: Mark)}
  <span
    class="mark"
    data-mark={mark.id}
    data-tone={mark.tone}
    data-live={mark.live || undefined}
    data-off={(pointed !== undefined && pointed !== mark.id) || undefined}
    style:--lane={mark.lane}
    style:left="{mark.from}%"
    style:width="{mark.size}%"
  >
    {#if mark.title && !small}<span class="title">{mark.title}</span>{/if}
  </span>
{/snippet}

<!--
  A stripe of its forehead for each step, as long as the step took. Those
  side by side ran at the same time, and below them are the subagents.
  The list of steps says the same in words, so this is only for the eye.
-->
<span
  class="map"
  data-small={small || undefined}
  style:--lanes={map.lanes}
  style:--tasks={map.tasks.length}
  aria-hidden="true"
  onpointermove={onPoint && ((event) => onPoint(markAt(event)?.id))}
  onpointerleave={onPoint && (() => onPoint(undefined))}
  onclick={onOpen && handleClick}
>
  <span class="steps">
    {#each map.steps as mark (mark.id)}{@render stripe(mark)}{/each}
  </span>
  {#if map.tasks.length > 0}
    <span class="tasks">
      {#each map.tasks as mark (mark.id)}{@render stripe(mark)}{/each}
    </span>
  {/if}
</span>

<style>
  @layer components {
    .map {
      --thick: 0.6875rem;
      --between: 0.1875rem;
      --task: 1.0625rem;
      display: grid;
      gap: 0.25rem;
      padding-block: 0.25rem 0.5rem;

      &[data-small] {
        --thick: clamp(
          0.125rem,
          calc(0.75rem / (var(--lanes) + var(--tasks)) - 1px),
          0.375rem
        );
        --between: 1px;
        --task: var(--thick);
        gap: 1px;
        padding: 0;
        pointer-events: none;
      }
    }

    .steps,
    .tasks {
      position: relative;
      display: block;
      overflow: hidden;
      height: calc(var(--count) * (var(--size) + var(--between)));
      transition: height var(--time-settle) var(--glide);
    }

    .steps {
      --count: var(--lanes);
      --size: var(--thick);
    }

    .tasks {
      --count: min(var(--tasks), 8);
      --size: var(--task);

      @container pane (width < 40rem) {
        --count: min(var(--tasks), 3);
      }
    }

    .mark {
      position: absolute;
      top: calc(var(--lane) * (var(--size) + var(--between)));
      min-width: 3px;
      height: var(--size);
      background: var(--ink-3);
      clip-path: polygon(0 0, 100% 28%, 100% 72%, 0 100%);
      animation: draw var(--time-settle) var(--glide) backwards;
      transition:
        left var(--time-settle) var(--glide),
        width var(--time-settle) var(--glide),
        clip-path var(--time-settle) var(--glide),
        opacity var(--time-tint) linear,
        background var(--time-tint) linear;

      &[data-tone='change'] {
        background: var(--ember);
      }

      &[data-tone='crew'] {
        background: var(--crew);
      }

      &[data-tone='failed'] {
        background: var(--danger);
      }

      /* Not cut to a point before it is over. It grows with the clock. */
      &[data-live] {
        clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%);
        transition-duration: 100ms;
        transition-timing-function: linear;
      }

      &[data-off] {
        opacity: 0.3;
      }
    }

    .title {
      display: block;
      overflow: hidden;
      padding-inline: 0.375rem 0.75rem;
      font-size: 0.625rem;
      font-weight: 550;
      line-height: var(--size);
      text-overflow: clip;
      white-space: nowrap;
      color: var(--ink-inverse);
    }

    @keyframes draw {
      from {
        opacity: 0;
        filter: blur(3px);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .mark {
        animation: none;
        transition: none;
      }
    }
  }
</style>
