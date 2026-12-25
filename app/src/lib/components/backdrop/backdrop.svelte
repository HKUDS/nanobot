<script lang="ts">
  import { prefersReducedMotion } from 'svelte/motion'

  import { darkness } from '#lib/state/darkness.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import type { Look } from '#lib/types/backdrop.js'
  import { soft } from '#lib/utils/motion.js'
  import { Painter } from '#lib/utils/painter.js'

  /**
   * Letters cover more than what they are drawn from.
   */
  const DENSE = 0.6

  /**
   * It moves so slowly that more would not be seen.
   */
  const FRAME_MS = 1000 / 15
  const FINEST = 2

  const host = getHost()

  const own = $derived(preferences.all)
  const isImage = $derived(own.ground === 'image')
  const backdrop = $derived(host().backdrop)
  const look = $derived<Look>({
    ground: own.ground,
    effect: own.effect,
    cell: own.cell,
    strength: isImage
      ? 1 - backdrop.style.veil / 100
      : (own.strength / 100) * (own.effect === 'dither' ? DENSE : 1),
    blur: isImage ? backdrop.style.blur : 0,
  })
  const moves = $derived(
    own.groundMoves &&
      own.ground !== 'plain' &&
      !prefersReducedMotion.current,
  )
  const seen = $derived(
    own.ground !== 'plain' && (!isImage || backdrop.image !== undefined),
  )

  let width = $state(0)
  let height = $state(0)

  $effect(() => {
    if (isImage) backdrop.want()
  })

  function painterFor(canvas: HTMLCanvasElement): Painter | undefined {
    try {
      return new Painter(canvas)
    } catch {
      // Without it the ground is plain, as it is for most people.
      return undefined
    }
  }

  function draw(canvas: HTMLCanvasElement) {
    const painter = painterFor(canvas)
    if (!painter) return
    /**
     * How long it has moved, so that it goes on from where it stood.
     */
    let elapsed = 0

    $effect(() => {
      painter.show(backdrop.image)
      const frame = {
        width,
        height,
        scale: Math.min(FINEST, devicePixelRatio),
        dark: darkness.current,
      }
      const paint = () =>
        painter.paint(look, { ...frame, seconds: elapsed / 1000 })
      paint()
      if (!moves) return
      let last = performance.now()
      let next = requestAnimationFrame(function step(now) {
        next = requestAnimationFrame(step)
        if (now - last < FRAME_MS) return
        // A tab that was away has not missed anything.
        elapsed += Math.min(now - last, 2 * FRAME_MS)
        last = now
        paint()
      })
      return () => cancelAnimationFrame(next)
    })
    return () => painter.dispose()
  }
</script>

<!-- Behind everything, and only when the user asked for it. -->
{#if seen}
  <div
    class="backdrop"
    transition:soft={{ by: 0 }}
    bind:clientWidth={width}
    bind:clientHeight={height}
    aria-hidden="true"
  >
    <canvas {@attach draw}></canvas>
  </div>
{/if}

<style>
  @layer components {
    .backdrop {
      position: absolute;
      inset: 0;
      z-index: -1;
      overflow: hidden;
      pointer-events: none;
    }

    canvas {
      display: block;
      width: 100%;
      height: 100%;
    }
  }
</style>
