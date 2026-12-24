<script lang="ts">
  import type { Activity } from '#lib/types/agent.js'

  interface Props {
    /**
     * The glyph takes the text colour at rest and turns ember only while
     * the agent is running.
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

  const id = $props.id()
</script>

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
  <mask
    id="{id}-eyes"
    maskUnits="userSpaceOnUse"
    x="0"
    y="-20"
    width="759"
    height="758"
  >
    <rect x="0" y="-20" width="759" height="758" fill="white" />
    <g class="eyes">
      <rect class="eye" x="176" y="320" width="100" height="170" rx="50" />
      <rect class="eye" x="484" y="320" width="100" height="170" rx="50" />
    </g>
  </mask>
  <path
    mask="url(#{id}-eyes)"
    fill="currentColor"
    d="M229 127C309 112 354 107 379 108C405 107 450 112 530 127L682 12C706-7 728-3 729 27L731 340L755 481C761 526 755 537 746 549C735 560 729 565 704 581L612 637C570 662 509 714 487 715L272 716C251 716 243 703 202 678L55 582C30 565 24 560 13 549C4 538-2 527 4 482L28 341L30 27C31-2 53-7 77 13Z"
  />
</svg>

<style>
  @layer components {
    .mark {
      flex-shrink: 0;
      transition: color var(--time-move) linear;

      &:not([data-activity='idle']) {
        color: var(--ember);
      }
    }

    .eyes {
      fill: black;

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
