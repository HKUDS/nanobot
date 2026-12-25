<script lang="ts">
  import type { LinkNode } from 'stream-markdown-parser'

  import { filePlace, isWebLink } from '#lib/utils/markdown.js'

  import FileButton from './file-button.svelte'
  import LinkCard from './link-card.svelte'
  import { getMarkdownContext } from './markdown.svelte'
  import Nodes from './nodes.svelte'

  interface Props {
    node: LinkNode
  }

  let { node }: Props = $props()

  const context = getMarkdownContext()

  const href = $derived(node.href.replace(/^file:\/\//u, ''))
  const place = $derived(
    filePlace(decodeURI(href)) ?? { path: decodeURI(href) },
  )
</script>

{#snippet web(props: Record<string, unknown> = {})}
  <a {...props} {href} target="_blank" rel="noreferrer">
    <Nodes nodes={node.children} />
  </a>
{/snippet}

{#if node.loading}
  <Nodes nodes={node.children} />
{:else if isWebLink(href)}
  {#if context.lookAt && /^https?:/u.test(href)}
    <LinkCard {href} look={context.lookAt} children={web} />
  {:else}
    {@render web({ title: node.title ?? undefined })}
  {/if}
{:else if href.startsWith('#')}
  <a {href}><Nodes nodes={node.children} /></a>
{:else}
  <FileButton {place} look="link">
    <Nodes nodes={node.children} />
  </FileButton>
{/if}
