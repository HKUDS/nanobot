<script lang="ts" module>
  import { createContext } from 'svelte'

  import type { MarkdownHost } from '#lib/types/markdown.js'

  interface MarkdownContext extends MarkdownHost {
    readonly live: boolean
  }

  export const [getMarkdownContext, setMarkdownContext] =
    createContext<MarkdownContext>()
</script>

<script lang="ts">
  import { Pacer } from '#lib/state/pacer.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { createMarkdownReader } from '#lib/utils/markdown.js'

  import Nodes from './nodes.svelte'

  interface Props extends MarkdownHost {
    text: string
    /**
     * More of it is still being written.
     */
    live?: boolean
    class?: string
  }

  let {
    text,
    live = false,
    files,
    mediaUrl,
    lookAt,
    class: className = '',
  }: Props = $props()

  const read = createMarkdownReader()
  const pacer = new Pacer(
    () => text,
    () => live,
    () => preferences.all.pace,
  )
  const nodes = $derived(read(pacer.text, pacer.done))

  setMarkdownContext({
    get live() {
      return !pacer.done
    },
    get lookAt() {
      return lookAt
    },
    get files() {
      return files
    },
    mediaUrl: (src) => mediaUrl?.(src) ?? src,
  })
</script>

<!--
  An answer. Text sits in the column; code runs through the margin, where
  its line numbers hang.
-->
<div class="markdown {className}" data-live={!pacer.done || undefined}>
  <Nodes {nodes} />
</div>

<style>
  @layer components {
    .markdown {
      /* As many words to a line whatever size they are read at. */
      --measure: calc(45 * var(--reading-size));
      font-size: var(--reading-size);
      line-height: var(--reading-leading);
      overflow-wrap: break-word;
    }

    .markdown :global {
      & > * {
        margin-block: 0.75em;
      }

      & > :first-child {
        margin-block-start: 0;
      }

      & > :last-child {
        margin-block-end: 0;
      }

      & > :not(.listing, .drawing) {
        margin-inline-start: var(--margin);
      }

      & > :is(p, ul, ol, blockquote, dl):not(:has(.katex-display)),
      & > :is(h2, h3, h4, h5, h6) {
        max-width: var(--measure);
      }

      /* Lines that are still being written would jump about. */
      &:not([data-live]) :is(p, li) {
        text-wrap: pretty;
      }

      :is(h2, h3, h4, h5, h6) {
        margin-block: 1.6em 0.5em;
        font-size: 1em;
        font-weight: 650;
        line-height: 1.35;
        letter-spacing: -0.012em;
        text-wrap: balance;
      }

      h2 {
        font-size: 1.375em;
        line-height: 1.25;
        letter-spacing: -0.02em;
      }

      h3 {
        font-size: 1.1875em;
        line-height: 1.3;
      }

      h4 {
        font-size: 1.0625em;
        letter-spacing: -0.008em;
      }

      /* A heading belongs to what comes after it. */
      :is(h2, h3, h4, h5, h6) + :is(p, ul, ol, blockquote) {
        margin-block-start: 0;
      }

      :is(ul, ol) {
        padding-inline-start: 1.375em;
        list-style: disc;
      }

      ol {
        list-style: decimal;
      }

      li {
        padding-inline-start: 0.125em;

        &::marker {
          font-variant-numeric: tabular-nums;
          color: var(--ink-3);
        }

        & + li {
          margin-block-start: 0.3em;
        }

        & > * {
          margin-block: 0.3em;
        }

        & > p:first-child {
          margin-block-start: 0;
        }

        &:has(> .check, > p > .check) {
          margin-inline-start: -1.375em;
          list-style: none;
        }
      }

      strong {
        font-weight: 650;
      }

      a {
        color: inherit;
        text-decoration: underline;
        text-decoration-color: var(--edge);
        text-decoration-thickness: 1px;
        text-underline-offset: 0.2em;

        &:hover {
          text-decoration-color: currentcolor;
        }
      }

      :is(code, [data-look='code']) {
        font-family: var(--font-mono);
        font-size: 0.875em;
        font-weight: 500;
        overflow-wrap: anywhere;
      }

      code {
        padding: 0.125em 0.3em;
        border-radius: var(--radius-xs);
        background: var(--well);
      }

      blockquote {
        padding-inline-start: 1em;
        box-shadow: inset 2px 0 0 var(--faint);
        color: var(--ink-2);

        & > * + * {
          margin-block-start: 0.6em;
        }
      }

      hr {
        height: 1px;
        margin-block: 1.75em;
        border: none;
        background: var(--line);
      }

      mark {
        border-radius: 2px;
        background: var(--warning-soft);
        color: inherit;
      }

      dt {
        font-weight: 600;
      }

      dd {
        margin: 0 0 0.5em 1em;
      }

      .katex {
        font-size: 1.1em;
      }

      .ink {
        animation: ink-in 240ms linear both;
      }
    }

    @keyframes -global-ink-in {
      from {
        opacity: 0;
        filter: blur(2.5px);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .markdown :global(.ink) {
        animation: none;
      }
    }
  }
</style>
