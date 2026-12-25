<script lang="ts">
  import type { Snippet } from 'svelte'

  import { glide } from '#lib/utils/motion.js'
  import { roam } from '#lib/utils/roam.js'

  interface Props {
    /**
     * Matches what arrow keys go to.
     */
    target: string
    busy?: boolean
    children: Snippet
  }

  let { target, busy = false, children }: Props = $props()
</script>

<!--
  Shelves side by side, as many as there is room for. They keep their order,
  so each is found where it was.
-->
<div class="scroll" aria-busy={busy}>
  <div
    class="shelves"
    role="presentation"
    {@attach roam(target)}
    {@attach glide}
  >
    {@render children()}
  </div>
</div>

<style>
  @layer components {
    .scroll {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      scrollbar-gutter: stable;

      :global(:root[data-passing='section']) & {
        view-transition-name: place;
      }
    }

    .shelves {
      display: grid;
      grid-template-columns: repeat(
        auto-fill,
        minmax(min(100%, 18rem), 1fr)
      );
      gap: 2rem 2.5rem;
      align-items: start;
      max-width: 100rem;
      padding: 1rem 1.25rem 5rem;
      margin-inline: auto;
    }

    @media (width < 48rem) {
      .shelves {
        padding-inline: 1rem;
      }
    }
  }
</style>
