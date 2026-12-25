<script lang="ts">
  interface Props {
    /**
     * The computer it stands for is there.
     */
    on: boolean
  }

  let { on }: Props = $props()
</script>

<!-- A computer, and at its corner whether it is connected. Drawn on the 16
     grid of ICONS.md. -->
<svg
  class="link-mark"
  data-on={on || undefined}
  width="16"
  height="16"
  viewBox="0 0 16 16"
  fill="none"
  stroke="currentColor"
  stroke-width="1.25"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <path
    d="M8.5 11H4.8A2.3 2.3 0 0 1 2.5 8.7V5.3A2.3 2.3 0 0 1 4.8 3H11.2A2.3 2.3 0 0 1 13.5 5.3V7.75"
  />
  <path d="M5.5 13.5H8.25" />
  <circle class="badge" cx="12.25" cy="11.75" r="2.25" stroke="none" />
</svg>

<style>
  @layer components {
    .link-mark {
      flex: none;
    }

    .badge {
      fill: var(--ink-3);
      transition: fill var(--time-settle) linear;

      .link-mark[data-on] & {
        fill: var(--success);
      }
    }
  }
</style>
