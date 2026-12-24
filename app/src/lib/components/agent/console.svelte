<script lang="ts">
  import ArrowUp from '@lucide/svelte/icons/arrow-up'
  import Square from '@lucide/svelte/icons/square'
  import type { Snippet } from 'svelte'

  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Tooltip from '#lib/components/ui/tooltip.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type {
    Activity,
    Picture as PictureData,
  } from '#lib/types/agent.js'

  import Picture from './picture.svelte'

  interface Props {
    draft?: string
    activity?: Activity
    /**
     * What the agent is doing now.
     */
    status?: string
    /**
     * An exact value beside the status, such as elapsed time.
     */
    fact?: string
    /**
     * Replies the agent offers. The first is its suggestion.
     */
    choices?: readonly string[]
    attachments?: readonly PictureData[]
    placeholder: string
    label: string
    field?: HTMLTextAreaElement
    onSend: () => void
    onStop: () => void
    onChoose?: (choice: string) => void
    onDetach?: (attachment: PictureData) => void
    tools?: Snippet
    class?: string
  }

  let {
    draft = $bindable(''),
    activity = 'idle',
    status = '',
    fact,
    choices = [],
    attachments = [],
    placeholder,
    label,
    field = $bindable(),
    onSend,
    onStop,
    onChoose,
    onDetach,
    tools,
    class: className = '',
  }: Props = $props()

  const busy = $derived(activity !== 'idle')
  const empty = $derived(draft.trim() === '' && attachments.length === 0)

  function send() {
    if (!busy && !empty) onSend()
  }

  function handleEnter(event: KeyboardEvent) {
    if (event.shiftKey) return
    event.preventDefault()
    send()
  }

  function handleKeydown(event: KeyboardEvent) {
    // Enter and Escape belong to the input method while it is composing.
    if (event.isComposing) return
    if (event.key === 'Enter') handleEnter(event)
    if (event.key === 'Escape' && busy) onStop()
  }
</script>

<!--
  Where you and the agent meet. Its face is always in the margin, and
  whatever it is doing or needs from you unfolds inside the same object.
-->
<div class="console {className}">
  <div class="body">
    <div class="ui-reveal" data-open={busy || undefined} inert={!busy}>
      <div>
        <div class="status" role="status">
          <span class="ui-item-label">{status}</span>
          {#if fact}<span class="ui-fact">{fact}</span>{/if}
        </div>
      </div>
    </div>

    <div
      class="ui-reveal"
      data-open={attachments.length > 0 || undefined}
      inert={attachments.length === 0}
    >
      <div>
        <div class="attachments">
          {#each attachments as attachment (attachment.name)}
            <Picture
              picture={attachment}
              compact
              onRemove={() => onDetach?.(attachment)}
            />
          {/each}
        </div>
      </div>
    </div>

    <div class="entry">
      <NanobotMark {activity} size={20} class="face" />
      <textarea
        bind:this={field}
        bind:value={draft}
        rows="1"
        {placeholder}
        aria-label={label}
        onkeydown={handleKeydown}
      ></textarea>
    </div>

    <div
      class="ui-reveal"
      data-open={choices.length > 0 || undefined}
      inert={choices.length === 0}
    >
      <div>
        <div class="choices">
          {#each choices as choice, index (choice)}
            <Button
              variant={index === 0 ? 'primary' : 'secondary'}
              onclick={() => onChoose?.(choice)}
            >
              {choice}
            </Button>
          {/each}
        </div>
      </div>
    </div>

    <div class="tools">
      {@render tools?.()}
      <Tooltip
        text={busy ? m.agent_stop() : m.agent_send()}
        shortcut={busy ? 'Esc' : '↵'}
      >
        {#snippet children(props)}
          <Button
            {...props}
            variant={busy ? 'live' : 'primary'}
            icon
            disabled={!busy && empty}
            aria-label={busy ? m.agent_stop() : m.agent_send()}
            onclick={() => (busy ? onStop() : send())}
          >
            {#if busy}
              <Square size={10} fill="currentColor" aria-hidden="true" />
            {:else}
              <ArrowUp size={16} aria-hidden="true" />
            {/if}
          </Button>
        {/snippet}
      </Tooltip>
    </div>
  </div>
</div>

<style>
  @layer components {
    .console {
      border-radius: var(--radius-xl);
      /* Two flat planes. The hard stop is the fold, in line with the code's. */
      background: linear-gradient(
        90deg,
        var(--console-lit) var(--fold),
        var(--console) var(--fold)
      );
      box-shadow: var(--lift-console);
    }

    /* Everything inside resolves its colours as dark, in both themes. */
    .body {
      color-scheme: dark;
      padding: 0.5rem;
      color: var(--ink);
    }

    .entry {
      display: grid;
      grid-template-columns: calc(var(--margin) - 0.5rem) minmax(0, 1fr);

      & > :global(.face) {
        justify-self: end;
        /* Centred on the margin's plane. */
        margin: 0.5rem calc((var(--margin) + var(--hang) - 20px) / 2) 0 0;
      }
    }

    textarea {
      display: block;
      width: 100%;
      max-height: 12rem;
      padding: 0.375rem 0.5rem 0.375rem 0;
      border: none;
      background: none;
      font-size: var(--reading-size);
      line-height: var(--reading-leading);
      outline: none;
      resize: none;
      field-sizing: content;

      &::placeholder {
        color: var(--ink-3);
        opacity: 1;
      }

      @media (pointer: coarse) {
        font-size: 1rem;
      }
    }

    .status {
      display: flex;
      align-items: center;
      gap: var(--space-3);
      padding: 0.25rem 0.5rem 0.125rem calc(var(--margin) - 0.5rem);
      font-size: var(--text-sm);
      color: var(--ember-text);
    }

    .attachments {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      padding: 0.375rem 0.5rem 0.25rem calc(var(--margin) - 0.5rem);
    }

    .choices {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      padding: 0.25rem 2px 0.5rem calc(var(--margin) - 0.5rem);
    }

    .tools {
      display: flex;
      align-items: center;
      gap: var(--space-1);
      /* The first icon, not its button, lines up with the words above. */
      padding-inline-start: calc(
        var(--margin) - 0.5rem - (var(--control-md) - 1rem) / 2
      );
    }
  }
</style>
