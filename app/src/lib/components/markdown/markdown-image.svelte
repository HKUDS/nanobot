<script lang="ts">
  import type { ImageNode } from 'stream-markdown-parser'

  import { m } from '#lib/paraglide/messages.js'
  import { viewer } from '#lib/state/viewer.svelte.js'

  import { getMarkdownContext } from './markdown.svelte'

  interface Props {
    node: ImageNode
  }

  let { node }: Props = $props()

  const { mediaUrl } = getMarkdownContext()

  let broken = $state(false)
  const src = $derived(mediaUrl?.(node.src) ?? node.src)
</script>

{#if broken}
  <span class="broken">{node.alt || node.src}</span>
{:else if !node.loading}
  <button
    type="button"
    aria-label={m.view_open()}
    onclick={() => viewer.show([{ name: node.alt || node.src, src }])}
  >
    <img
      {src}
      alt={node.alt}
      title={node.title ?? undefined}
      loading="lazy"
      decoding="async"
      referrerpolicy="no-referrer"
      onerror={() => (broken = true)}
    />
  </button>
{/if}

<style>
  @layer components {
    button {
      display: block;
      cursor: zoom-in;
    }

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
