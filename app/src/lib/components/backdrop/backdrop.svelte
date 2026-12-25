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
  /**
   * How long the letters take to come in.
   */
  const COME_MS = 620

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
  /**
   * What it is made of. Letters come in anew when this is another.
   */
  const kind = $derived(`${own.ground} ${own.effect}`)
  const lettered = $derived(own.effect === 'dither')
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

  /**
   * Letters come in by themselves, so there is nothing to fade in.
   */
  function appear(node: Element) {
    const fade = soft(node, { by: 0 })
    return (options?: { direction?: 'in' | 'out' }) =>
      lettered && options?.direction === 'in'
        ? { duration: 0 }
        : fade(options)
  }

  function draw(canvas: HTMLCanvasElement) {
    const painter = painterFor(canvas)
    if (!painter) return
    /**
     * How long it has moved, so that it goes on from where it stood.
     */
    let elapsed = 0
    let drawnKind: string | undefined
    /**
     * When letters began to come in. Infinite until the first frame is
     * there, as making it takes long and would be missed.
     */
    let began = -COME_MS

    /**
     * Fast at first, then slower.
     */
    function shownAt(now: number): number {
      const left = 1 - Math.min(1, Math.max(0, now - began) / COME_MS)
      return 1 - left ** 3
    }

    function begin(isNew: boolean) {
      const calm = !lettered || prefersReducedMotion.current
      if (calm) began = -COME_MS
      else if (isNew) began = Infinity
    }

    $effect(() => {
      const isOther = painter.show(backdrop.image)
      begin(isOther || kind !== drawnKind)
      drawnKind = kind
      const frame = {
        width,
        height,
        scale: Math.min(FINEST, devicePixelRatio),
        dark: darkness.current,
      }
      let last = performance.now()
      let shown = shownAt(last)
      const paint = () =>
        painter.paint(look, { ...frame, shown, seconds: elapsed / 1000 })
      function advance(now: number) {
        // A tab that was away has not missed anything.
        if (moves) elapsed += Math.min(now - last, 2 * FRAME_MS)
        last = now
        began = Math.min(began, now)
        shown = shownAt(now)
        paint()
      }
      paint()
      if (!moves && shown === 1) return
      let next = requestAnimationFrame(function step(now) {
        const comes = shown < 1
        if (moves || comes) next = requestAnimationFrame(step)
        if (comes || now - last >= FRAME_MS) advance(now)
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
    transition:appear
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
