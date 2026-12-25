<script lang="ts">
  import type { Activity } from '#lib/types/agent.js'

  interface Props {
    /**
     * The eyes say it: they look around, read along, or are half closed.
     */
    activity?: Activity
    /**
     * Pixels. Keep it even.
     */
    size?: number
    /**
     * Omit when nearby text already says what is happening.
     */
    label?: string
    class?: string
  }

  let {
    activity = 'idle',
    size = 16,
    label,
    class: className = '',
  }: Props = $props()

  /**
   * Eyes true to the logo would be too small to be seen moving.
   */
  const small = $derived(size < 28)
  const eye = $derived(
    small
      ? { y: 326, width: 100, height: 170 }
      : { y: 352, width: 72, height: 122 },
  )
</script>

<!-- The logo in its own colours, wherever it is shown. -->
<svg
  class="mark {className}"
  data-activity={activity}
  width={size}
  height={size}
  viewBox="0 -20 759 758"
  role={label ? 'img' : undefined}
  aria-label={label}
  aria-hidden={label ? undefined : 'true'}
>
  <path
    d="M229.029 127.134C308.64 112.113 354.143 106.879 379.029 108.134V716.634L272.029 715.634C251.029 715.634 243.029 702.634 201.529 678.134L54.5291 581.634C30.0291 565.134 23.9802 560.075 13.0291 549.134C3.52914 537.634 -1.97086 526.634 3.52914 481.634L28.0291 340.634L29.5291 27.1337C31.0291 -2.36625 53.0291 -6.86625 77.0291 12.6337L229.029 127.134Z"
    fill="#F4A949"
  />
  <path
    d="M529.842 126.817C450.231 111.796 404.728 106.562 379.842 107.817V716.317L486.842 715.317C509.342 714.317 570.342 661.817 611.842 637.317L704.342 581.317C728.842 564.817 734.891 559.759 745.842 548.817C755.342 537.317 760.842 526.317 755.342 481.317L730.842 340.317L729.342 26.817C727.842 -2.68287 705.842 -7.18287 681.842 12.3171L529.842 126.817Z"
    fill="#EF8E30"
  />
  <path
    d="M143.342 497.317H1.84164C-6.15857 550.317 22.8417 557.817 56.3419 582.817L143.342 497.317Z"
    fill="#E27223"
  />
  <path
    d="M615.342 496.817H757.001C765.002 549.817 735.842 557.317 702.342 582.317L615.342 496.817Z"
    fill="#D96016"
  />
  <path
    d="M379.342 716.317V517.817H288.342C239.842 517.817 243.342 531.817 144.842 640.817L233.342 698.817C245.302 707.847 260.342 717.317 275.342 715.817L379.342 716.317Z"
    fill="#FBCB89"
  />
  <path
    d="M379.342 716.317V517.817H470.342C518.842 517.817 513.342 528.317 611.842 637.317L522.842 698.817C510.881 707.847 495.342 715.817 483.342 715.817L379.342 716.317Z"
    fill="#F7B066"
  />
  <path
    d="M439.342 517.817H318.342L379.842 583.317L439.342 517.817Z"
    fill="#C85513"
  />
  <path
    d="M379.342 583.317V517.817H438.842L379.342 583.317Z"
    fill="#BA470A"
  />
  <path
    d="M338.342 109.317Q379.342 104.817 420.342 109.317L391.592 304.817C391.151 307.817 384.342 318.317 379.342 318.317S367.533 307.817 367.092 304.817Z"
    fill="#DA6619"
  />
  <path
    d="M445.8 112.8C479 117 497 120 530 126.8C530 126.8 468 246.3 463.3 253.1C458.8 260.3 450 262.3 446.9 251C443.8 240.3 445.8 112.8 445.8 112.8Z"
    fill="#D35E14"
  />
  <path
    d="M311.842 251.317C314.842 240.317 313.842 112.817 313.842 112.817C281.05 117.181 262.657 120.321 229.842 126.817C229.842 126.817 291.842 246.317 296.342 253.317C300.842 260.317 308.842 262.317 311.842 251.317Z"
    fill="#DF6E23"
  />
  <path
    d="M562.842 166.317L686.842 67.8171V278.317L562.842 166.317Z"
    fill="#D66114"
  />
  <path
    d="M196.342 166.317L72.3416 67.8171V278.317L196.342 166.317Z"
    fill="#E17125"
  />
  <path
    d="M752.342 465.817L625.342 432.817L737.497 377.487L752.342 465.817Z"
    fill="#D66015"
  />
  <path
    d="M6.34164 464.817L134.342 432.004L21.3031 376.986L6.34164 464.817Z"
    fill="#E06B1F"
  />
  <g class="eyes">
    {#each [226, 534] as middle (middle)}
      <rect
        class="eye"
        x={middle - eye.width / 2}
        rx={eye.width / 2}
        {...eye}
      />
    {/each}
  </g>
</svg>

<style>
  @layer components {
    .mark {
      flex-shrink: 0;
    }

    .eyes {
      fill: #a8430a;

      .mark[data-activity='thinking'] & {
        animation: look 3.6s var(--glide) infinite;
      }

      .mark[data-activity='working'] & {
        animation: read 1.6s ease-in-out infinite;
      }
    }

    /* Half-closed: still here, nothing to do until the wait is over. */
    .eye {
      transform-box: fill-box;
      transform-origin: center;
      transition: scale var(--time-settle) var(--glide);

      .mark[data-activity='waiting'] & {
        scale: 1 0.32;
      }
    }

    @keyframes look {
      0%,
      100% {
        translate: -52px -36px;
      }

      50% {
        translate: 52px -36px;
      }
    }

    @keyframes read {
      0%,
      100% {
        translate: -48px 36px;
      }

      70% {
        translate: 48px 36px;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .mark .eyes {
        animation: none;
      }
    }
  }
</style>
