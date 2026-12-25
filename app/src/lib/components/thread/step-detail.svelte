<script lang="ts">
  import Listing from '#lib/components/agent/listing.svelte'
  import Markdown from '#lib/components/markdown/markdown.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { ListingLine } from '#lib/types/agent.js'
  import type { Step, ToolStep } from '#lib/types/thread.js'
  import { isString } from '#lib/utils/guard.js'
  import { languageOf, toolKind, withoutAside } from '#lib/utils/tools.js'

  import FileEdit from './file-edit.svelte'

  interface Props {
    step: Step
    /**
     * Only a look at it, while it goes on.
     */
    brief?: boolean
  }

  let { step, brief = false }: Props = $props()

  const room = getRoom()

  const LIMIT = 14
  const BRIEF = 6
  const limit = $derived(brief ? BRIEF : LIMIT)

  /**
   * Files come numbered already: `12| text`.
   */
  function numbered(text: string): ListingLine {
    const found = /^ *(?<number>\d+)[|\t] ?(?<rest>.*)$/u.exec(text)?.groups
    if (!found) return { text }
    return { number: Number(found.number), text: found.rest ?? '' }
  }

  function linesOf(text: string, kind: string): ListingLine[] {
    const lines = withoutAside(text).trimEnd().split('\n')
    return kind === 'read'
      ? lines.map(numbered)
      : lines.map((line) => ({ text: line }))
  }

  function commandLines({ args, result }: ToolStep): ListingLine[] {
    const command = String(args.command ?? args.input ?? '').split('\n')
    return [
      ...command.map((text) => ({ kind: 'command' as const, text })),
      ...(result ? linesOf(result, 'run') : []),
    ]
  }

  /**
   * What a tool of someone else's was given.
   */
  function givenLines({ args }: ToolStep): ListingLine[] {
    return Object.keys(args).length > 0
      ? JSON.stringify(args, null, 2)
          .split('\n')
          .map((text) => ({ text }))
      : []
  }
</script>

<div class="detail">
  {#if step.type === 'thought'}
    <Markdown
      class="thought"
      text={step.text}
      live={step.state === 'running'}
      openFile={room().openFile}
    />
  {:else if step.type === 'remark'}
    <p class="remark">{step.text}</p>
  {:else if step.type === 'tool'}
    {const kind = $derived(toolKind(step.name))}
    {#if step.edits.length > 0}
      {#each step.edits as edit (edit.path)}
        <FileEdit {edit} limit={brief ? LIMIT : undefined} />
      {/each}
    {:else if kind === 'run'}
      <Listing lines={commandLines(step)} {limit} />
    {:else}
      {#if kind === 'use' || !step.result}
        <Listing
          title={step.name}
          lines={givenLines(step)}
          language="json"
          {limit}
        />
      {/if}
      {#if step.result}
        <Listing
          title={kind === 'use' ? m.agent_result() : undefined}
          lines={linesOf(step.result, kind)}
          language={
            kind === 'read' && isString(step.args.path)
              ? languageOf(step.args.path)
              : ''
          }
          {limit}
        />
      {/if}
      {#if kind === 'read' && isString(step.args.path)}
        <Button
          size="sm"
          variant="ghost"
          class="open"
          onclick={() => room().openFile(String(step.args.path))}
        >
          {m.agent_open_file()}
        </Button>
      {/if}
    {/if}
    {#if step.error}
      <p class="error">{withoutAside(step.error)}</p>
    {/if}
  {/if}
</div>

<style>
  @layer components {
    .detail {
      display: flex;
      flex-direction: column;
      gap: var(--space-1);
      padding-block: 0.25rem 0.75rem;

      & > :global(.thought) {
        --reading-size: var(--text-sm);
        --reading-leading: 1.55;
        color: var(--ink-2);
      }

      & > :global(.open) {
        align-self: start;
        margin-inline-start: calc(var(--margin) - 0.5rem);
      }
    }

    .remark,
    .error {
      margin-inline-start: var(--margin);
      font-size: var(--text-sm);
      overflow-wrap: anywhere;
      white-space: pre-wrap;
      color: var(--ink-2);
    }

    .error {
      font-family: var(--font-mono);
      font-size: var(--text-xs);
      color: var(--danger);
    }
  }
</style>
