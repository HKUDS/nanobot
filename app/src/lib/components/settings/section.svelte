<script lang="ts">
  import type { Snippet } from 'svelte'

  import { glide, soft } from '#lib/utils/motion.js'

  interface Props {
    title?: string
    note?: string
    tools?: Snippet
    children: Snippet
  }

  let { title, note, tools, children }: Props = $props()
</script>

<!-- Some settings that belong together. Space keeps them apart, not boxes. -->
<section class="section ui-part" transition:soft>
  {#if title}
    <header>
      <div>
        <h2>{title}</h2>
        {#if note}<p>{note}</p>{/if}
      </div>
      {@render tools?.()}
    </header>
  {/if}
  <div class="rows" {@attach glide}>{@render children()}</div>
</section>

<style>
  @layer components {
    .section + :global(.section) {
      margin-block-start: 2.25rem;
    }

    header {
      display: flex;
      gap: var(--space-4);
      align-items: center;
      justify-content: space-between;
      min-height: var(--control-md);
      margin-block-end: 0.375rem;
    }

    h2 {
      font-size: var(--text-md);
      font-weight: 650;
    }

    p {
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    .rows {
      display: grid;
    }
  }
</style>
