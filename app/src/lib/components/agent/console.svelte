<script lang="ts">
  import ArrowUp from '@lucide/svelte/icons/arrow-up'
  import ListEnd from '@lucide/svelte/icons/list-end'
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
  import { keyLabel } from '#lib/utils/keys.js'
  import type { Span } from '#lib/utils/mentions.js'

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
    /**
     * Something besides words is ready to go.
     */
    filled?: boolean
    /**
     * Names in the draft that mean something.
     */
    marks?: readonly Span[]
    /**
     * The draft is code, not prose.
     */
    code?: boolean
    /**
     * Unfolds above the draft.
     */
    top?: Snippet
    /**
     * Stands where the draft would be.
     */
    stand?: Snippet
    /**
     * Beside the button that sends.
     */
    actions?: Snippet
    /**
     * Sees a key before the console does. Returns whether it was used.
     */
    onKey?: (event: KeyboardEvent) => boolean
    /**
     * While the agent works, the user may ask for it to come later.
     */
    onSend: (later: boolean) => void
    onCaret?: (position: number) => void
    onPaste?: (event: ClipboardEvent) => void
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
    filled = false,
    marks = [],
    code = false,
    top,
    stand,
    actions,
    onKey,
    onCaret,
    onPaste,
    onSend,
    onStop,
    onChoose,
    onDetach,
    tools,
    class: className = '',
  }: Props = $props()

  const busy = $derived(activity !== 'idle')
  const told = $derived(busy && status !== '')
  const empty = $derived(
    draft.trim() === '' && attachments.length === 0 && !filled,
  )

  /**
   * The draft in pieces, with the names that mean something set apart.
   */
  const pieces = $derived.by(() => {
    const cuts = marks.flatMap(({ start, end }) => [start, end])
    const edges = [0, ...cuts, draft.length]
    return edges.slice(1).map((end, index) => ({
      text: draft.slice(edges[index], end),
      marked: index % 2 === 1,
    }))
  })

  function send(later = false) {
    if (!empty) onSend(busy && later)
  }

  /**
   * Without a keyboard, Return is the only way to a new line.
   */
  const typing = matchMedia('(pointer: fine)')

  function handleEnter(event: KeyboardEvent) {
    if (event.shiftKey || !typing.matches) return
    event.preventDefault()
    if (!event.repeat) send(event.metaKey || event.ctrlKey)
  }

  const keys: Record<string, (event: KeyboardEvent) => void> = {
    Enter: handleEnter,
    Escape: () => {
      if (busy) onStop()
    },
  }

  function composing(event: KeyboardEvent) {
    // Safari ends the composition before its Enter, and leaves this code.
    return event.isComposing || event.keyCode === 229
  }

  function handleKeydown(event: KeyboardEvent) {
    // Enter and Escape belong to the input method while it is composing.
    if (composing(event) || onKey?.(event)) return
    keys[event.key]?.(event)
  }

  function tellCaret({
    currentTarget,
  }: {
    currentTarget: HTMLTextAreaElement
  }) {
    onCaret?.(currentTarget.selectionStart)
  }
</script>

<!--
  Where you and the agent meet. Its face is always in the margin, and
  whatever it is doing or needs from you unfolds inside the same object.
-->
<div class="console {className}">
  <div class="body">
    <div class="ui-reveal" data-open={told || undefined} inert={!told}>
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

    {@render top?.()}

    <div class="entry">
      <NanobotMark {activity} size={20} class="face" />
      {#if stand}{@render stand()}{/if}
      <div class="paper" data-code={code || undefined} hidden={!!stand}>
        {#if marks.length > 0}
          <div class="mirror" aria-hidden="true">
            {#each pieces as piece, index (index)}
              {#if piece.marked}
                <mark>{piece.text}</mark>
              {:else}
                {piece.text}
              {/if}
            {/each}
          </div>
        {/if}
        <textarea
          bind:this={field}
          bind:value={draft}
          rows="1"
          {placeholder}
          aria-label={label}
          spellcheck={!code}
          onkeydown={handleKeydown}
          onkeyup={tellCaret}
          oninput={tellCaret}
          onclick={tellCaret}
          onpaste={onPaste}
        ></textarea>
      </div>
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
      {@render actions?.()}
      {#if busy}
        <Tooltip text={m.agent_stop()} shortcut="Esc">
          {#snippet children(props)}
            <Button
              {...props}
              variant="live"
              icon
              aria-label={m.agent_stop()}
              onclick={onStop}
            >
              <Square size={10} fill="currentColor" aria-hidden="true" />
            </Button>
          {/snippet}
        </Tooltip>
      {/if}
      {#if busy && !empty}
        <Tooltip text={m.agent_queue()} shortcut={keyLabel('mod+enter')}>
          {#snippet children(props)}
            <Button
              {...props}
              variant="ghost"
              icon
              aria-label={m.agent_queue()}
              onclick={() => send(true)}
            >
              <ListEnd size={16} aria-hidden="true" />
            </Button>
          {/snippet}
        </Tooltip>
      {/if}
      {#if !busy || !empty}
        <Tooltip
          text={busy ? m.agent_join() : m.agent_send()}
          shortcut={keyLabel('enter')}
        >
          {#snippet children(props)}
            <Button
              {...props}
              variant="primary"
              icon
              disabled={empty}
              aria-label={busy ? m.agent_join() : m.agent_send()}
              onclick={() => send()}
            >
              <ArrowUp size={16} aria-hidden="true" />
            </Button>
          {/snippet}
        </Tooltip>
      {/if}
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

    /* The draft and what lies behind it share one cell, and scroll as one. */
    .paper {
      display: grid;
      max-height: min(16rem, 40dvh);
      overflow-y: auto;
      scrollbar-width: none;
      font-size: var(--reading-size);
      line-height: var(--reading-leading);

      &[hidden] {
        display: none;
      }

      &[data-code] {
        font-family: var(--font-mono);
        font-size: var(--text-sm);
      }

      & > * {
        grid-area: 1 / 1;
        padding: 0.375rem 0.5rem 0.375rem 0;
      }
    }

    .mirror {
      overflow-wrap: break-word;
      white-space: pre-wrap;
      color: transparent;
    }

    mark {
      border-radius: 3px;
      background: var(--well-press);
      box-shadow: 0 0 0 2px var(--well-press);
      color: transparent;
    }

    textarea {
      display: block;
      width: 100%;
      border: none;
      overflow: hidden;
      background: none;
      font: inherit;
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
