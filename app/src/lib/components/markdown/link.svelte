<script lang="ts">
  import type { LinkNode } from 'stream-markdown-parser'

  import { filePlace, isWebLink } from '#lib/utils/markdown.js'

  import { getMarkdownContext } from './markdown.svelte'
  import Nodes from './nodes.svelte'

  interface Props {
    node: LinkNode
  }

  let { node }: Props = $props()

  const { openFile } = getMarkdownContext()

  const href = $derived(node.href.replace(/^file:\/\//u, ''))
  const place = $derived(
    filePlace(decodeURI(href)) ?? { path: decodeURI(href) },
  )
</script>

{#if node.loading}
  <Nodes nodes={node.children} />
{:else if isWebLink(href)}
  <a
    {href}
    title={node.title ?? undefined}
    target="_blank"
    rel="noreferrer"
  >
    <Nodes nodes={node.children} />
  </a>
{:else if href.startsWith('#')}
  <a {href}><Nodes nodes={node.children} /></a>
{:else}
  <button
    type="button"
    class="link"
    title={place.path}
    onclick={() => openFile?.(place.path, place.line)}
  >
    <Nodes nodes={node.children} />
  </button>
{/if}

<style>
  @layer components {
    .link {
      display: inline;
      text-align: start;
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
