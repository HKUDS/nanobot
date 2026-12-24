<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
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
    class?: string
  }

  let {
    title,
    fact,
    added,
    deleted,
    lines,
    class: className = '',
  }: Props = $props()

  const spoken = $derived({
    add: m.agent_line_added(),
    remove: m.agent_line_removed(),
  })
  const pointing = $derived(lines.some((line) => line.kind === 'mark'))
</script>

<!--
  Code, diffs and command output are one thing: exact lines, set on the page
  with their numbers in the margin. Nothing is boxed.
-->
<figure class="listing {className}" data-pointing={pointing || undefined}>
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
    </figcaption>
  {/if}
  <div class="side" aria-hidden="true">
    {#each lines as line, index (index)}
      <span class="note ui-fact" data-kind={line.kind}>
        {line.kind === 'command' ? '$' : line.number}
      </span>
    {/each}
  </div>
  <div class="scroll">
    <div class="lines">
      {#each lines as line, index (index)}
        <div class="line" data-kind={line.kind}>
          {#if line.kind === 'add' || line.kind === 'remove'}
            <span class="spoken">{spoken[line.kind]}:</span>
          {/if}{line.text || ' '}
        </div>
      {/each}
    </div>
  </div>
</figure>

<style>
  @layer components {
    .listing {
      display: grid;
      grid-template-columns: var(--fold) minmax(0, 1fr);
      margin: 0;
    }

    figcaption {
      display: flex;
      grid-column: 2;
      align-items: baseline;
      gap: var(--space-2);
      min-width: 0;
      padding: 0 0 0.375rem var(--hang);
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

    /* The margin is its own plane, one tone off, and meets the code in a fold. */
    .side {
      display: flex;
      flex-direction: column;
      background: var(--well);
      user-select: none;
    }

    .note {
      height: var(--line-sm);
      padding-inline-end: 0.5rem;
      line-height: var(--line-sm);
      text-align: end;
      white-space: pre;
    }

    .scroll {
      min-width: 0;
      overflow-x: auto;
      scrollbar-width: none;
    }

    .lines {
      width: max-content;
      min-width: 100%;
      font-family: var(--font-mono);
      font-size: var(--text-xs);
      line-height: var(--line-sm);
      tab-size: 4;
    }

    .line {
      position: relative;
      height: var(--line-sm);
      padding-inline: var(--hang) 0.75rem;
      white-space: pre;

      .listing[data-pointing] & {
        color: var(--ink-3);
      }
    }

    /* A strip runs through both planes and folds with them. */
    .line[data-kind='add'] {
      background: var(--success-soft);
    }

    .line[data-kind='remove'] {
      background: var(--danger-soft);
    }

    .note[data-kind='add'] {
      background: color-mix(
        in oklab,
        var(--success-soft),
        var(--success) 9%
      );
      color: color-mix(in oklab, var(--success) 70%, var(--ink));
    }

    .note[data-kind='remove'] {
      background: color-mix(in oklab, var(--danger-soft), var(--danger) 9%);
      color: color-mix(in oklab, var(--danger) 70%, var(--ink));
    }

    .line::before {
      position: absolute;
      inset-inline-start: 4px;
    }

    .line[data-kind='add']::before {
      content: '+' / '';
      color: var(--success);
    }

    .line[data-kind='remove']::before {
      content: '−' / '';
      color: var(--danger);
    }

    .line[data-kind='command'] {
      font-weight: 600;
    }

    .listing[data-pointing] .line[data-kind='mark'] {
      font-weight: 600;
      color: var(--ink);
    }

    .note[data-kind='mark'] {
      font-weight: 700;
      color: var(--ink);
    }

    .spoken {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
  }
</style>
