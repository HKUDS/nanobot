<script lang="ts">
  import type { Snippet } from 'svelte'

  import { soft } from '#lib/utils/motion.js'

  interface Props {
    /**
     * When this is another one, so is what is shown.
     */
    of: unknown
    /**
     * As tall as what holds it, for what scrolls by itself.
     */
    fill?: boolean
    children: Snippet
  }

  let { of, fill = false, children }: Props = $props()
</script>

<!-- One thing gives way to another in the same place. -->
<div class="swap" data-fill={fill || undefined}>
  {#key of}
    <div class="one" transition:soft>{@render children()}</div>
  {/key}
</div>

<style>
  @layer components {
    .swap {
      position: relative;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;

      &[data-fill] {
        flex: 1;
        grid-template-rows: minmax(0, 1fr);
        min-height: 0;
      }
    }

    .one {
      grid-area: 1 / 1;
      min-width: 0;

      .swap[data-fill] > & {
        display: flex;
        flex-direction: column;
        min-height: 0;
      }
    }
  }
</style>
