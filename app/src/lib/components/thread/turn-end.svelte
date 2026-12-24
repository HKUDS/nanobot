<script lang="ts">
  import { goto } from '$app/navigation'
  import FileDiff from '@lucide/svelte/icons/file-diff'
  import GitFork from '@lucide/svelte/icons/git-fork'
  import Waypoints from '@lucide/svelte/icons/waypoints'

  import Failure from '#lib/components/agent/failure.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import Tooltip from '#lib/components/ui/tooltip.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import type { UIFileEdit } from '#lib/types/messages.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { failureNote, failureTitle } from '#lib/utils/failure.js'
  import { topicLink } from '#lib/utils/links.js'
  import { tokens } from '#lib/utils/number.js'

  interface Props {
    turn: Turn
    last: boolean
  }

  let { turn, last }: Props = $props()

  const room = getRoom()

  const answer = $derived(turn.answer)
  const files = $derived(
    [...turn.edits].map(([path, edits]) => ({
      path,
      name: edits[0]?.path ?? path,
      ...total(edits),
    })),
  )
  const model = $derived(answer?.sources?.at(-1)?.model ?? turn.model)
  const facts = $derived(
    [
      model,
      turn.usage?.completion_tokens &&
        m.turn_tokens({ count: tokens(turn.usage.completion_tokens) }),
    ].filter(Boolean),
  )

  /**
   * The gateway adds it up where it can, or the steps are added here.
   */
  function total(edits: readonly UIFileEdit[]) {
    const whole = edits.at(-1)?.turn_diff
    if (whole) return { added: whole.added, deleted: whole.deleted }
    return {
      added: edits.reduce((sum, { added }) => sum + added, 0),
      deleted: edits.reduce((sum, { deleted }) => sum + deleted, 0),
    }
  }

  function fork() {
    void attempt(async () => {
      const chatId = await room().fork(turn)
      const { topics } = room().host
      topics.add(chatId, {
        title: room().topic?.title,
        workspaceScope: room().topic?.session.workspaceScope,
      })
      await goto(topicLink(chatId))
    }, m.turn_fork_failed())
  }
</script>

{#if turn.failure && turn.outcome === 'failed'}
  <div class="failure">
    <Failure
      title={failureTitle(turn.failure)}
      note={failureNote(turn.failure)}
      detail={turn.failure.message}
    />
  </div>
{/if}

{#if files.length > 0}
  <ul class="files" aria-label={m.change_title()}>
    {#each files as file (file.path)}
      <li>
        <button
          type="button"
          class="ui-margin"
          onclick={() => room().show({ type: 'changes', turnId: turn.id })}
        >
          <span class="ui-fact">
            <FileDiff size={12} aria-hidden="true" />
          </span>
          <span class="file">
            <span class="name">{file.name}</span>
            {#if file.added}
              <span class="ui-fact added">+{file.added}</span>
            {/if}
            {#if file.deleted}
              <span class="ui-fact deleted">−{file.deleted}</span>
            {/if}
          </span>
        </button>
      </li>
    {/each}
  </ul>
{/if}

{#if answer || facts.length > 0}
  <footer class="end" data-last={last || undefined}>
    {#if answer}<CopyButton text={answer.text} label={m.turn_copy()} />{/if}
    {#if !room().quiet && turn.inputs.length > 0}
      <Tooltip text={m.turn_fork()}>
        {#snippet children(props)}
          <Button
            {...props}
            variant="ghost"
            size="sm"
            icon
            aria-label={m.turn_fork()}
            onclick={fork}
          >
            <GitFork size={14} aria-hidden="true" />
          </Button>
        {/snippet}
      </Tooltip>
    {/if}
    {#if turn.requests.some(({ graph }) => graph)}
      <Tooltip text={m.context_open()}>
        {#snippet children(props)}
          <Button
            {...props}
            variant="ghost"
            size="sm"
            icon
            aria-label={m.context_open()}
            onclick={() =>
              room().show({
                type: 'context',
                requestId: turn.requests.findLast(({ graph }) => graph)?.id,
              })
            }
          >
            <Waypoints size={14} aria-hidden="true" />
          </Button>
        {/snippet}
      </Tooltip>
    {/if}
    <span class="ui-fact">{facts.join(' · ')}</span>
    {#if turn.fallback}<span class="ui-fact">{m.turn_fallback()}</span>{/if}
  </footer>
{/if}

<style>
  @layer components {
    :global(.turn:is(:hover, :focus-within)) .end {
      opacity: 1;
    }

    .failure {
      padding-block: var(--space-2) var(--space-3);
    }

    .files {
      margin: 0;
      padding: 0.25rem 0 0.5rem;
      list-style: none;

      & button {
        align-items: center;
        width: 100%;
        min-height: 1.625rem;
        border-radius: var(--radius-sm);
        text-align: start;
        cursor: default;
      }

      & .ui-fact:first-child {
        display: grid;
        justify-content: end;
      }
    }

    .file {
      display: flex;
      gap: 0.5rem;
      align-items: baseline;
      min-width: 0;
    }

    .name {
      overflow: hidden;
      font-family: var(--font-mono);
      font-size: var(--text-xs);
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--ink-2);

      button:hover & {
        text-decoration: underline;
        text-underline-offset: 0.2em;
        color: var(--ink);
      }
    }

    .added {
      color: var(--success);
    }

    .deleted {
      color: var(--danger);
    }

    .end {
      display: flex;
      gap: 0.125rem;
      align-items: center;
      margin-inline-start: calc(var(--margin) - 0.3125rem);
      min-height: var(--control-sm);
      opacity: 0;
      transition: opacity 160ms linear;

      &[data-last] {
        opacity: 1;
      }

      & > .ui-fact {
        margin-inline-start: 0.5rem;
      }

      @media (hover: none) {
        opacity: 1;
      }
    }
  }
</style>
