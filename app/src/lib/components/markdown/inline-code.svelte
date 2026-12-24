<script lang="ts">
  import { filePlace } from '#lib/utils/markdown.js'

  import { getMarkdownContext } from './markdown.svelte'

  interface Props {
    code: string
  }

  let { code }: Props = $props()

  const { openFile } = getMarkdownContext()
  const place = $derived(filePlace(code))
</script>

{#if place && openFile}
  <button
    type="button"
    class="file"
    onclick={() => openFile(place.path, place.line)}
  >
    {code}
  </button>
{:else}
  <code>{code}</code>
{/if}

<style>
  @layer components {
    .file {
      display: inline;
      padding: 0.125em 0.3em;
      border-radius: var(--radius-xs);
      background: var(--well);
      text-align: start;

      &:hover {
        background: var(--well-press);
      }
    }
  }
</style>
