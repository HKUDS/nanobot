<script lang="ts">
  import type { CodeBlockNode } from 'stream-markdown-parser'

  import Listing from '#lib/components/agent/listing.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { diagrams } from '#lib/state/renderers.svelte.js'
  import { viewer } from '#lib/state/viewer.svelte.js'
  import type { ListingLine } from '#lib/types/agent.js'

  import { getMarkdownContext } from './markdown.svelte'

  interface Props {
    node: CodeBlockNode
  }

  let { node }: Props = $props()

  const context = getMarkdownContext()

  let showSource = $state(false)

  /**
   * Some write a file name after the language.
   */
  const language = $derived(node.language.split(/[\s:]/u)[0] ?? '')
  const title = $derived(
    /(?:title=|:)"?(?<name>[^\s"]+)/u.exec(node.language)?.groups?.name,
  )
  const isDiagram = $derived(language === 'mermaid' && !node.loading)
  const drawn = $derived(
    isDiagram ? diagrams.current?.(node.code) : undefined,
  )
  const drawing = $derived(drawn?.svg)

  function diffLine(text: string): ListingLine {
    if (text.startsWith('+')) return { kind: 'add', text: text.slice(1) }
    if (text.startsWith('-')) return { kind: 'remove', text: text.slice(1) }
    return { text: text.replace(/^ /u, '') }
  }

  const lines = $derived.by((): ListingLine[] => {
    const texts = node.code.replace(/\n$/u, '').split('\n')
    return language === 'diff'
      ? texts.map(diffLine)
      : texts.map((text, index) => ({ text, number: index + 1 }))
  })
</script>

{#if drawing && !showSource}
  <figure class="drawing">
    <div class="canvas">{@html drawing}</div>
    <span class="acts">
      <button
        type="button"
        onclick={() =>
          viewer.show([{ name: title ?? 'Mermaid', svg: drawing }])
        }
      >
        {m.view_enlarge()}
      </button>
      <button type="button" onclick={() => (showSource = true)}>
        {m.markdown_source()}
      </button>
    </span>
  </figure>
{:else}
  {#if isDiagram && diagrams.failed}
    <p class="problem">
      {m.markdown_unloaded()}
      <button type="button" onclick={() => diagrams.retry()}>
        {m.ui_try_again()}
      </button>
    </p>
  {:else if drawn && !drawing}
    <p class="problem" title={drawn.problem}>
      {m.markdown_undrawn()}
    </p>
  {/if}
  <Listing
    title={title ?? (language || m.markdown_code())}
    {lines}
    {language}
    copy={node.code}
    live={context.live}
    class="code"
  >
    {#snippet tools()}
      {#if drawing}
        <button
          type="button"
          class="source"
          onclick={() => (showSource = false)}
        >
          {m.markdown_diagram()}
        </button>
      {/if}
    {/snippet}
  </Listing>
{/if}

<style>
  @layer components {
    .drawing {
      --diagram-fill: var(--well);
      display: flex;
      flex-direction: column;
      gap: var(--space-2);
      align-items: start;
      padding-inline-start: var(--margin);
    }

    .acts {
      display: flex;
      gap: var(--space-3);
    }

    .problem {
      display: flex;
      gap: var(--space-2);
      margin-block-end: var(--space-1);
      padding-inline-start: var(--margin);
      font-size: var(--text-xs);
      color: var(--ink-3);
    }

    .canvas {
      max-width: 100%;
      overflow: auto;

      & > :global(svg) {
        display: block;
        max-width: 100%;
        height: auto;
      }
    }

    button {
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-3);

      &:hover {
        color: var(--ink);
      }
    }
  }
</style>
