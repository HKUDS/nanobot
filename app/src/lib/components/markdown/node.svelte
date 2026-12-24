<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import type { KnownNode } from '#lib/types/markdown.js'

  import CodeBlock from './code-block.svelte'
  import Html from './html.svelte'
  import Ink from './ink.svelte'
  import InlineCode from './inline-code.svelte'
  import Link from './link.svelte'
  import MarkdownImage from './markdown-image.svelte'
  import MathSetting from './math-setting.svelte'
  import Nodes from './nodes.svelte'
  import Table from './table.svelte'

  interface Props {
    node: KnownNode
  }

  let { node }: Props = $props()

  /**
   * Nodes that only wrap others.
   */
  const WRAPPERS: Partial<Record<KnownNode['type'], string>> = {
    paragraph: 'p',
    strong: 'strong',
    emphasis: 'em',
    strikethrough: 's',
    highlight: 'mark',
    insert: 'ins',
    subscript: 'sub',
    superscript: 'sup',
    blockquote: 'blockquote',
    list_item: 'li',
    vmr_container: 'div',
  }

  /**
   * The page has its own first heading.
   */
  function headingLevel(level: number): number {
    return level > 5 ? 6 : level + 1
  }

  const wrapper = $derived(WRAPPERS[node.type])
</script>

{#if node.type === 'text'}
  <Ink text={node.content} />
{:else if wrapper && 'children' in node}
  <svelte:element this={wrapper}>
    <Nodes nodes={node.children ?? []} />
  </svelte:element>
{:else if node.type === 'heading'}
  <svelte:element this={`h${headingLevel(node.level)}`}>
    <Nodes nodes={node.children} />
  </svelte:element>
{:else if node.type === 'inline_code'}
  <InlineCode code={node.code} />
{:else if node.type === 'link'}
  <Link {node} />
{:else if node.type === 'list'}
  <svelte:element
    this={node.ordered ? 'ol' : 'ul'}
    start={node.ordered ? node.start : undefined}
  >
    <Nodes nodes={node.items} />
  </svelte:element>
{:else if node.type === 'code_block'}
  <CodeBlock {node} />
{:else if node.type === 'table'}
  <Table {node} />
{:else if node.type === 'image'}
  <MarkdownImage {node} />
{:else if node.type === 'math_inline'}
  <MathSetting source={node.content} />
{:else if node.type === 'math_block'}
  <MathSetting source={node.content} block />
{:else if node.type === 'hardbreak'}
  <br />
{:else if node.type === 'thematic_break'}
  <hr />
{:else if node.type === 'checkbox' || node.type === 'checkbox_input'}
  <span
    class="check"
    data-on={node.checked || undefined}
    role="img"
    aria-label={node.checked ? m.markdown_done() : m.markdown_open()}
  ></span>
{:else if node.type === 'admonition'}
  <blockquote>
    <strong>{node.title}</strong>
    <Nodes nodes={node.children} />
  </blockquote>
{:else if node.type === 'definition_list'}
  <dl>
    {#each node.items as item, index (index)}
      <dt><Nodes nodes={item.term} /></dt>
      <dd><Nodes nodes={item.definition} /></dd>
    {/each}
  </dl>
{:else if node.type === 'footnote'}
  <div class="footnote">
    <sup>{node.id}</sup>
    <Nodes nodes={node.children} />
  </div>
{:else if node.type === 'footnote_reference'}
  <sup>{node.id}</sup>
{:else if node.type === 'emoji'}
  {node.markup}
{:else if node.type === 'html_block' || node.type === 'html_inline'}
  <Html {node} />
{:else}
  {node.raw}
{/if}

<style>
  @layer components {
    .check {
      display: inline-grid;
      place-items: center;
      width: 0.9375em;
      height: 0.9375em;
      margin-inline-end: 0.5em;
      vertical-align: -0.125em;
      border-radius: 3px;
      box-shadow: inset 0 0 0 1px var(--edge);

      &[data-on] {
        background: var(--ink);
        box-shadow: none;
      }

      &[data-on]::after {
        content: '';
        width: 0.25em;
        height: 0.5em;
        margin-block-start: -0.125em;
        border: solid var(--plane);
        border-width: 0 1.5px 1.5px 0;
        rotate: 45deg;
      }
    }

    .footnote {
      display: flex;
      gap: 0.5em;
      font-size: 0.875em;
      color: var(--ink-2);
    }
  }
</style>
