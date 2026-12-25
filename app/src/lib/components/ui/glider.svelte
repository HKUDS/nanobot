<script lang="ts">
  import { follow } from '#lib/utils/follow.js'

  interface Props {
    /**
     * Matches the item to sit behind, within the parent element.
     */
    target: string
  }

  let { target }: Props = $props()
</script>

<span class="glider" aria-hidden="true" {@attach follow(target)}></span>

<style>
  @layer components {
    .glider {
      position: absolute;
      inset-block-start: 0;
      left: 0;
      border-radius: var(--glider-radius, var(--radius-md));
      background: var(--glider-fill, var(--key));
      box-shadow: var(--glider-lift, none);
      opacity: 0;
      pointer-events: none;
      transition:
        opacity var(--time-tint) linear,
        translate var(--glider-time, 180ms) var(--glide),
        width var(--glider-time, 180ms) var(--glide),
        height var(--glider-time, 180ms) var(--glide);
    }
  }
</style>
