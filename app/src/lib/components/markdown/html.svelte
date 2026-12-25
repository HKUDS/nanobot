<script lang="ts">
  import type {
    HtmlBlockNode,
    HtmlInlineNode,
  } from 'stream-markdown-parser'

  import Nodes from './nodes.svelte'

  interface Props {
    node: HtmlBlockNode | HtmlInlineNode
  }

  let { node }: Props = $props()

  /**
   * Harmless without attributes. Anything else is shown as written.
   */
  const ALLOWED = new Set([
    'b',
    'blockquote',
    'del',
    'details',
    'div',
    'em',
    'i',
    'ins',
    'kbd',
    'li',
    'mark',
    'ol',
    'p',
    's',
    'small',
    'span',
    'strong',
    'sub',
    'summary',
    'sup',
    'u',
    'ul',
  ])

  const tag = $derived(node.tag?.toLowerCase() ?? '')
</script>

{#if tag === 'br'}
  <br />
{:else if tag === 'hr'}
  <hr />
{:else if ALLOWED.has(tag) && node.children?.length}
  <svelte:element this={tag}>
    <Nodes nodes={node.children} />
  </svelte:element>
{:else}
  {node.content}
{/if}
