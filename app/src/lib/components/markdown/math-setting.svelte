<script lang="ts">
  import { mathSetter } from '#lib/state/renderers.svelte.js'

  interface Props {
    source: string
    block?: boolean
  }

  let { source, block = false }: Props = $props()

  const html = $derived(mathSetter.current?.(source, block))
</script>

<!-- KaTeX escapes what it is given and allows no links or HTML by default. -->
{#if html === undefined}
  <code>{source}</code>
{:else if block}
  <div class="math">
    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
    {@html html}
  </div>
{:else}
  {@html html}
{/if}

<style>
  @layer components {
    .math {
      overflow: auto hidden;
      scrollbar-width: none;
    }
  }
</style>
