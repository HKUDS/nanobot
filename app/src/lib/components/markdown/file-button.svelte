<script lang="ts">
  import type { Snippet } from 'svelte'

  import ContextMenu from '#lib/components/ui/context-menu.svelte'
  import type { FilePlace } from '#lib/utils/markdown.js'

  import { getMarkdownContext } from './markdown.svelte'

  interface Props {
    place: FilePlace
    /**
     * As it stood in the text: a name in code, or the words of a link.
     */
    look: 'code' | 'link'
    children: Snippet
  }

  let { place, look, children }: Props = $props()

  const context = getMarkdownContext()
  const menu = $derived(context.files?.menu(place.path) ?? [])
</script>

<!-- A file the agent speaks of. Press it to read it. -->
<ContextMenu items={menu} inline>
  <button
    type="button"
    data-look={look}
    title={place.path}
    onclick={() => context.files?.open(place.path, place.line)}
  >
    {@render children()}
  </button>
</ContextMenu>

<style>
  @layer components {
    button {
      display: inline;
      text-align: start;
    }

    [data-look='code'] {
      padding: 0.125em 0.3em;
      border-radius: var(--radius-xs);
      background: var(--well);

      &:hover {
        background: var(--well-press);
      }
    }

    [data-look='link'] {
      text-decoration: underline;
      text-decoration-color: var(--edge);
      text-decoration-thickness: 1px;
      text-underline-offset: 0.2em;

      &:hover {
        text-decoration-color: currentcolor;
      }
    }
  }
</style>
