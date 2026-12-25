<script lang="ts">
  import type { KnownNode, MarkdownNode } from '#lib/types/markdown.js'

  import Node from './node.svelte'

  interface Props {
    nodes: readonly MarkdownNode[]
  }

  let { nodes }: Props = $props()
</script>

<!-- Text only grows at its end, so a place in the list is an identity. -->
{#each nodes as node, index (index)}<Node node={node as KnownNode} />{/each}
