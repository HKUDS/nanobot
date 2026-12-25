<script lang="ts">
  interface Props {
    size?: number
    /**
     * It is at work.
     */
    live?: boolean
  }

  let { size = 14, live = false }: Props = $props()
</script>

<!-- A subagent, in the colour of its line. -->
<svg
  class="crew-cat"
  data-live={live || undefined}
  width={size}
  height={size}
  viewBox="0 0 16 16"
  fill="none"
  aria-hidden="true"
>
  <path
    fill="currentColor"
    fill-rule="evenodd"
    d="M2.7 6.5L3.3 3.2C3.45 2.35 4.45 2.1 5.05 2.7L6.45 4.05C7.45 3.85 8.55 3.85 9.55 4.05L10.95 2.7C11.55 2.1 12.55 2.35 12.7 3.2L13.3 6.5C14.15 7.45 14.4 8.65 14.15 9.95C13.8 12.2 11.4 13.6 8 13.6C4.6 13.6 2.2 12.2 1.85 9.95C1.6 8.65 1.85 7.45 2.7 6.5ZM5.85 7.6C5.25 7.6 4.85 8.1 4.85 8.8C4.85 9.5 5.25 10 5.85 10C6.45 10 6.85 9.5 6.85 8.8C6.85 8.1 6.45 7.6 5.85 7.6ZM10.15 7.6C9.55 7.6 9.15 8.1 9.15 8.8C9.15 9.5 9.55 10 10.15 10C10.75 10 11.15 9.5 11.15 8.8C11.15 8.1 10.75 7.6 10.15 7.6Z"
  />
  <path
    stroke="currentColor"
    stroke-width="1.15"
    stroke-linecap="round"
    d="M.7 8.6L2.2 8.95M.9 10.7L2.4 10.25M15.3 8.6L13.8 8.95M15.1 10.7L13.6 10.25"
  />
</svg>

<style>
  @layer components {
    .crew-cat {
      flex: none;

      &[data-live] {
        animation: breathe 1.6s ease-in-out infinite;
      }
    }

    @keyframes breathe {
      50% {
        opacity: 0.45;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .crew-cat {
        animation: none !important;
      }
    }
  }
</style>
