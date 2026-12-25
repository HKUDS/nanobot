<script lang="ts">
  import type { Snippet } from 'svelte'

  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { highlighter } from '#lib/state/renderers.svelte.js'
  import type { ListingLine } from '#lib/types/agent.js'

  interface Props {
    /**
     * A path or a name. Leave it out when the first line says it.
     */
    title?: string
    /**
     * One exact value about the whole, such as "exit 0".
     */
    fact?: string
    added?: number
    deleted?: number
    lines: readonly ListingLine[]
    /**
     * A language, or the ending of a file name.
     */
    language?: string
    /**
     * Lets the whole be copied, as this text.
     */
    copy?: string
    /**
     * Show at most so many lines until asked for the rest.
     */
    limit?: number
    /**
     * Lines are still being written.
     */
    live?: boolean
    tools?: Snippet
    class?: string
  }

  let {
    title,
    fact,
    added,
    deleted,
    lines: allLines,
    language = '',
    copy,
    limit = Infinity,
    live = false,
    tools,
    class: className = '',
  }: Props = $props()

  /**
   * A few lines more are not worth asking for.
   */
  const SPARE = 6

  let all = $state(false)

  const cut = $derived(!all && allLines.length > limit + SPARE)
  const lines = $derived(cut ? allLines.slice(0, limit) : allLines)
  const painted = $derived(
    language
      ? highlighter.current?.(
          lines.map(({ text }) => text),
          language,
        )
      : undefined,
  )
  const spoken = $derived({
    add: m.agent_line_added(),
    remove: m.agent_line_removed(),
  })
  /**
   * Nothing would stand in the margin, so there is none.
   */
  const plain = $derived(
    lines.every(({ kind, number }) => !kind && number === undefined),
  )
  const pointing = $derived(lines.some((line) => line.kind === 'mark'))
</script>

<!--
  Code, diffs and command output are one thing: exact lines, set on the page
  with their numbers in the margin. All of it lies on one sheet, nearly
  opaque, so that it is read as well over an image.
-->
<figure
  class="listing {className}"
  data-plain={plain || undefined}
  data-pointing={pointing || undefined}
  data-live={live || undefined}
  data-wrap={preferences.all.codeWrap || undefined}
>
  {#if title !== undefined}
    <figcaption>
      <span class="title">{title}</span>
      {#if added !== undefined}
        <span class="ui-fact added">+{added}</span>
      {/if}
      {#if deleted !== undefined}
        <span class="ui-fact deleted">−{deleted}</span>
      {/if}
      {#if fact}
        <span class="ui-fact">{fact}</span>
      {/if}
      <span class="tools">
        {@render tools?.()}
        {#if copy !== undefined}<CopyButton text={copy} />{/if}
      </span>
    </figcaption>
  {/if}
  <div class="lines" role="presentation" data-quotable>
    {#each lines as line, index (index)}
      <div class="line" data-kind={line.kind}>
        <span class="note ui-fact" aria-hidden="true">
          {line.kind === 'command' ? '$' : line.number}
        </span>
        <span class="text">
          {#if line.kind === 'add' || line.kind === 'remove'}
            <span class="ui-spoken">{spoken[line.kind]}:</span>
          {/if}
          <!-- Escaped where it is painted. Every space in here is shown. -->
          <span class="code">
            {#if painted?.[index]}
              {@html painted[index]}
            {:else}
              {line.text || ' '}
            {/if}
          </span>
        </span>
      </div>
    {/each}
  </div>
  {#if cut}
    <button type="button" class="rest" onclick={() => (all = true)}>
      {m.agent_listing_rest({ count: allLines.length - lines.length })}
    </button>
  {/if}
</figure>

<style>
  @layer components {
    .listing {
      --pad: 0.75rem;
      position: relative;
      display: flex;
      flex-direction: column;
      min-width: 0;
      padding-block: 0.5rem;
      margin: 0;
      overflow: clip;
      border-radius: var(--radius-lg);
      background: color-mix(in oklab, var(--sheet) 90%, transparent);

      /* The strip for the numbers runs down all of it, and takes the round
         of its corners. */
      &::before {
        content: '';
        position: absolute;
        inset: 0 auto 0 0;
        width: var(--fold);
        background: var(--gutter);
      }

      /* Its words stand where those around it do, and the sheet reaches
         out. Whoever has a margin before those words says so. */
      &[data-plain] {
        margin-inline: calc(var(--indent, 0px) - var(--pad)) 0;
        --margin: var(--pad);
        --hang: var(--pad);
        --fold: 0px;
      }
    }

    figcaption {
      display: flex;
      align-items: center;
      gap: var(--space-2);
      min-width: 0;
      min-height: 1.625rem;
      padding-inline: var(--margin) 0.5rem;
      margin-block: -0.125rem 0.125rem;
    }

    .tools {
      display: flex;
      gap: 0.125rem;
      align-items: center;
      margin-inline-start: auto;
      opacity: 0;
      transition: opacity var(--time-tint) linear;

      .listing:is(:hover, :focus-within) & {
        opacity: 1;
      }

      @media (hover: none) {
        opacity: 1;
      }
    }

    .title {
      min-width: 0;
      overflow: hidden;
      font-family: var(--font-mono);
      font-size: var(--text-xs);
      font-weight: 600;
      line-height: var(--line-sm);
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .added {
      color: var(--success);
    }

    .deleted {
      color: var(--danger);
    }

    /* The numbers stay put when long lines are scrolled. */
    .lines {
      overflow-x: auto;
      font-family: var(--font-mono);
      font-size: var(--text-xs);
      line-height: var(--line-sm);
      tab-size: 4;
      scrollbar-width: none;
    }

    .line {
      display: grid;
      grid-template-columns: var(--fold) minmax(0, 1fr);
      width: max-content;
      min-width: 100%;

      .listing[data-plain] & {
        grid-template-columns: minmax(0, 1fr);
      }

      .listing[data-wrap] & {
        width: auto;
      }

      .listing[data-pointing] & {
        color: var(--ink-3);
      }

      .listing[data-live] &:last-child {
        animation: ui-enter 260ms linear;
      }
    }

    .note {
      position: sticky;
      inset-inline-start: 0;
      z-index: 1;
      padding-inline-end: 0.5rem;
      background: var(--gutter);
      line-height: var(--line-sm);
      text-align: end;
      white-space: pre;
      user-select: none;

      .listing[data-plain] & {
        display: none;
      }

      /* The number of a line is not a part of what is quoted. */
      &::highlight(quoted) {
        background-color: transparent;
      }
    }

    .text {
      position: relative;
      min-height: var(--line-sm);
      padding-inline: var(--hang) 0.75rem;
      white-space: normal;
    }

    .code {
      white-space: pre;

      .listing[data-wrap] & {
        overflow-wrap: anywhere;
        white-space: pre-wrap;
      }

      & > :global(i) {
        font-style: normal;
        color: var(--token);
      }

      /* Beside the line that is meant, the others stay back. */
      .listing[data-pointing] .line:not([data-kind='mark']) & > :global(i) {
        color: inherit;
      }
    }

    .rest {
      align-self: start;
      margin-inline-start: var(--margin);
      padding-block: 0.375rem;
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-3);

      &:hover {
        color: var(--ink);
      }
    }

    /* A strip runs through both planes and folds with them. */
    .line[data-kind='add'] > .text {
      background: var(--success-soft);
    }

    .line[data-kind='remove'] > .text {
      background: var(--danger-soft);
    }

    .line[data-kind='add'] > .note {
      background: color-mix(in oklab, var(--gutter), var(--success) 20%);
      color: color-mix(in oklab, var(--success) 70%, var(--ink));
    }

    .line[data-kind='remove'] > .note {
      background: color-mix(in oklab, var(--gutter), var(--danger) 18%);
      color: color-mix(in oklab, var(--danger) 70%, var(--ink));
    }

    .text::before {
      position: absolute;
      inset-inline-start: 4px;
    }

    .line[data-kind='add'] > .text::before {
      content: '+' / '';
      color: var(--success);
    }

    .line[data-kind='remove'] > .text::before {
      content: '−' / '';
      color: var(--danger);
    }

    .line[data-kind='command'] {
      font-weight: 600;
    }

    .listing[data-pointing] .line[data-kind='mark'] {
      font-weight: 600;
      color: var(--ink);

      & > .note {
        font-weight: 700;
        color: var(--ink);
      }
    }
  }
</style>
