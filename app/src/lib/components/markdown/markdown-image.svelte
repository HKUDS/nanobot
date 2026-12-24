<script lang="ts">
  import type { ImageNode } from 'stream-markdown-parser'

  import { getMarkdownContext } from './markdown.svelte'

  interface Props {
    node: ImageNode
  }

  let { node }: Props = $props()

  const { mediaUrl } = getMarkdownContext()

  let broken = $state(false)
</script>

{#if broken}
  <span class="broken">{node.alt || node.src}</span>
{:else if !node.loading}
  <img
    src={mediaUrl?.(node.src)}
    alt={node.alt}
    title={node.title ?? undefined}
    loading="lazy"
    decoding="async"
    referrerpolicy="no-referrer"
    onerror={() => (broken = true)}
  />
{/if}

<style>
  @layer components {
    img {
      display: block;
      max-width: 100%;
      max-height: 28rem;
      border-radius: var(--radius-md);
    }

    .broken {
      color: var(--ink-3);
    }
  }
</style>
