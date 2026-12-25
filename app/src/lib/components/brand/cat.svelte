<script lang="ts">
  import { onMount } from 'svelte'
  import { Spring } from 'svelte/motion'

  import type { Activity } from '#lib/types/agent.js'

  interface Props {
    /**
     * Pixels across. Only what is above its nose is seen.
     */
    size: number
    activity?: Activity
    /**
     * It does not look at what is private.
     */
    shut?: boolean
    /**
     * How much is written, for the eyes to follow along.
     */
    written?: number
  }

  let {
    size,
    activity = 'idle',
    shut = false,
    written = 0,
  }: Props = $props()

  /**
   * The logo as it is, plane by plane.
   */
  const PLANES = [
    {
      d: 'M229 127C309 112 354 107 380 108V717L272 716C251 716 243 703 202 678L55 582C30 565 24 560 13 549C4 538-2 527 4 482L28 341L30 27C31-2 53-7 77 13Z',
      fill: '#f4a949',
    },
    {
      d: 'M530 127C450 112 405 107 379 108V717L487 715C509 714 570 662 612 637L704 581C729 565 735 560 746 549C755 537 761 526 755 481L731 340L729 27C728-3 706-7 682 12Z',
      fill: '#ef8e30',
    },
    { d: 'M196 166L72 68V278Z', fill: '#e17125' },
    { d: 'M563 166L687 68V278Z', fill: '#d66114' },
    {
      d: 'M312 251C315 240 314 113 314 113C281 117 263 120 230 127C230 127 292 246 296 253C301 260 309 262 312 251Z',
      fill: '#df6e23',
    },
    {
      d: 'M338 109Q379 105 420 109L392 305C391 308 384 318 379 318S368 308 367 305Z',
      fill: '#da6619',
    },
    {
      d: 'M446 113C479 117 497 120 530 127C530 127 468 246 463 253C459 260 450 262 447 251C444 240 446 113 446 113Z',
      fill: '#d35e14',
    },
    { d: 'M6 465L134 432L21 377Z', fill: '#e06b1f' },
    { d: 'M752 466L625 433L737 377Z', fill: '#d66015' },
    { d: 'M143 497H2C-6 550 23 558 56 583Z', fill: '#e27223' },
    { d: 'M615 497H757C765 550 736 557 702 582Z', fill: '#d96016' },
  ] as const

  /**
   * How far the eyes can turn, in units of the drawing.
   */
  const REACH = { x: 22, y: 18 }
  const LINE = 64
  const DOZE = 40_000

  const gaze = new Spring({ x: 0, y: 0 }, { stiffness: 0.09, damping: 0.6 })

  let face = $state<SVGSVGElement>()
  let dozing = $state(false)
  let timer: ReturnType<typeof setTimeout> | undefined

  function wake() {
    dozing = false
    clearTimeout(timer)
    timer = setTimeout(() => (dozing = true), DOZE)
  }

  function clamp(value: number) {
    return Math.max(-1, Math.min(1, value))
  }

  function look({ clientX, clientY }: PointerEvent) {
    if (!face) return
    wake()
    const { left, top, width, height } = face.getBoundingClientRect()
    void gaze.set({
      x: clamp((clientX - left - width / 2) / 520) * REACH.x,
      y: clamp((clientY - top - height * 0.7) / 320) * REACH.y,
    })
  }

  /**
   * While words appear, they matter more than the pointer.
   */
  $effect(() => {
    if (written === 0) return
    wake()
    const along = (written % LINE) / LINE
    void gaze.set({ x: (along * 2 - 1) * REACH.x, y: REACH.y })
  })

  onMount(() => {
    wake()
    return () => clearTimeout(timer)
  })
</script>

<svelte:window onpointermove={look} />

<!--
  The logo, resting on the edge of whatever holds it. For the eye alone:
  nothing it shows is said only here.
-->
<svg
  bind:this={face}
  class="cat"
  data-activity={activity}
  data-shut={shut || undefined}
  data-dozing={(dozing && activity === 'idle') || undefined}
  width={size}
  height={(size * 518) / 759}
  viewBox="0 0 759 518"
  aria-hidden="true"
>
  {#each PLANES as { d, fill } (d)}<path {d} {fill} />{/each}
  <g transform="translate({gaze.current.x} {gaze.current.y})">
    <rect class="eye" x="190" y="352" width="72" height="122" rx="36" />
    <rect class="eye" x="498" y="352" width="72" height="122" rx="36" />
  </g>
</svg>

<style>
  @layer components {
    .cat {
      overflow: hidden;
      pointer-events: none;
    }

    .eye {
      fill: #a8430a;
      transform-box: fill-box;
      transform-origin: center;
      transition: scale var(--time-move) var(--glide);
      animation: blink 6.4s linear infinite;

      /* Narrowed at work. */
      .cat:not([data-activity='idle']) & {
        scale: 1 0.6;
      }

      [data-dozing] & {
        scale: 1 0.16;
      }

      .cat[data-shut] & {
        scale: 1.1 0.09;
      }
    }

    @keyframes blink {
      0%,
      46%,
      49%,
      93%,
      96%,
      100% {
        transform: scaleY(1);
      }

      47.5%,
      94.5% {
        transform: scaleY(0.06);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .eye {
        animation: none;
      }
    }
  }
</style>
