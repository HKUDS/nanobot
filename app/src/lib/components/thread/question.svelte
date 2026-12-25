<script lang="ts">
  import Pencil from '@lucide/svelte/icons/pencil'
  import { tick } from 'svelte'

  import Button from '#lib/components/ui/button.svelte'
  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import Textarea from '#lib/components/ui/textarea.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { isShell } from '#lib/state/post.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Delivery, Input } from '#lib/types/thread.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { fold, soft } from '#lib/utils/motion.js'
  import { clockTime, fullTime } from '#lib/utils/time.js'

  import Media from './media.svelte'

  interface Props {
    input: Input
    /**
     * Joined a turn that was already going on.
     */
    joined?: boolean
  }

  let { input, joined = false }: Props = $props()

  const room = getRoom()

  /**
   * Longer ones are a letter, not a heading.
   */
  const HEADING_LENGTH = 180
  const LONG = 900

  let opened = $state(false)
  let editor = $state<HTMLElement>()
  let draft = $derived(input.text)
  let sending = $state(false)

  const editing = $derived(room().editing === input.id)
  const heading = $derived(
    input.text.length <= HEADING_LENGTH &&
      !input.text.trim().includes('\n'),
  )
  const long = $derived(input.text.length > LONG)
  const mentions = $derived([
    ...input.apps.map(({ name }) => name),
    ...input.servers.map(({ name }) => name),
    ...input.topics.map(({ title }) => title),
  ])
  /**
   * Only plain text can be rewritten, and only by its writer.
   */
  const editable = $derived(
    !room().quiet &&
      !room().running &&
      !input.from &&
      mentions.length === 0 &&
      input.text.length > 0,
  )

  const lost = $derived(
    input.delivery === 'failed' && room().host.post.canRetry(input.id),
  )

  const notes: Partial<Record<Delivery, () => string>> = {
    sending: m.input_sending,
    waiting: m.input_waiting,
    failed: m.input_failed,
  }

  async function edit() {
    room().editing = input.id
    await tick()
    editor?.querySelector('textarea')?.focus()
  }

  async function send() {
    sending = true
    await attempt(
      () => room().rewrite(input.id, draft),
      m.input_edit_failed(),
    )
    sending = false
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.isComposing) return
    if (event.key === 'Escape') room().editing = undefined
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  }
</script>

<header
  class="question ui-margin"
  data-heading={(heading && !joined && !editing) || undefined}
  data-pending={input.delivery === 'sending' || undefined}
  id={input.id}
>
  <time
    class="ui-fact"
    datetime={new Date(input.at).toISOString()}
    title={fullTime(input.at)}
  >
    {clockTime(input.at)}
  </time>
  <div class="body">
    {#if input.from}
      <p class="from">
        {m.input_from({ name: input.from.session.name })}
      </p>
    {/if}
    {#if input.quote}<blockquote>{input.quote}</blockquote>{/if}
    {#if editing}
      <div class="editor" in:soft bind:this={editor}>
        <Textarea
          bind:value={draft}
          aria-label={m.input_edit()}
          onkeydown={handleKeydown}
        />
        <div class="decide">
          <p>{m.input_edit_hint()}</p>
          <Button onclick={() => (room().editing = undefined)}>
            {m.ui_cancel()}
          </Button>
          <Button
            variant="primary"
            disabled={sending || !draft.trim()}
            onclick={send}
          >
            {m.input_send()}
          </Button>
        </div>
      </div>
    {:else if input.text}
      <svelte:element
        this={heading && !joined ? 'h2' : 'p'}
        class="text"
        data-code={isShell(input.text) || undefined}
        data-clamped={(long && !opened) || undefined}
      >
        {input.text}
      </svelte:element>
      {#if long}
        <button
          type="button"
          class="more"
          aria-expanded={opened}
          onclick={() => (opened = !opened)}
        >
          {opened ? m.input_less() : m.input_more()}
        </button>
      {/if}
    {/if}
    {#if mentions.length > 0}
      <ul class="mentions">
        {#each mentions as mention, index (index)}<li>{mention}</li>{/each}
      </ul>
    {/if}
    {#if input.media.length > 0}<Media media={input.media} compact />{/if}
    {#if notes[input.delivery]}
      <p
        class="note"
        transition:fold
        data-failed={input.delivery === 'failed' || undefined}
      >
        {notes[input.delivery]?.()}
        {#if lost}
          <button
            type="button"
            onclick={() => room().host.post.retry(room().chatId, input.id)}
          >
            {m.ui_try_again()}
          </button>
        {/if}
      </p>
    {/if}
  </div>
  {#if !editing}
    <div class="acts">
      <CopyButton text={input.text} />
      {#if editable}
        <Button
          variant="ghost"
          size="sm"
          icon
          aria-label={m.input_edit()}
          onclick={edit}
        >
          <Pencil size={14} aria-hidden="true" />
        </Button>
      {/if}
    </div>
  {/if}
</header>

<style>
  @layer components {
    .question {
      position: relative;
      align-items: baseline;
      padding-block: var(--space-5) var(--space-2);
      scroll-margin-block-start: 0;

      /* What was asked stays in view for as long as its answer does. */
      &[data-heading] {
        position: sticky;
        inset-block-start: 0;
        z-index: 2;
        padding-block-end: var(--space-3);
        container-type: scroll-state;

        /* Only a heading with answers passing under it needs a ground. */
        &::before {
          position: absolute;
          inset: 0;
          z-index: -1;
          background: color-mix(in oklab, var(--plane) 92%, transparent);
          backdrop-filter: blur(18px);
          mask: linear-gradient(black calc(100% - 0.75rem), transparent);
          content: '';

          @supports (container-type: scroll-state) {
            opacity: 0;
            transition: opacity var(--time-tint) linear;

            @container scroll-state(stuck: top) {
              opacity: 1;
            }
          }
        }
      }
    }

    .text {
      max-width: 42rem;
      font-size: var(--reading-size);
      line-height: var(--reading-leading);
      overflow-wrap: break-word;
      white-space: pre-wrap;
      color: var(--ink);
      transition: color 200ms linear;

      .question[data-pending] & {
        color: var(--ink-3);
      }

      &[data-code] {
        font-family: var(--font-mono);
        font-size: var(--text-sm);
      }

      &[data-clamped] {
        max-height: 12lh;
        overflow: hidden;
        mask-image: linear-gradient(black 70%, transparent);
      }
    }

    h2.text {
      font-size: calc(var(--reading-size) + 0.125rem);
      font-weight: 650;
      line-height: 1.4;
      letter-spacing: -0.014em;
      text-wrap: pretty;
    }

    .body {
      min-width: 0;
    }

    .from,
    .note,
    .more {
      font-size: var(--text-xs);
      color: var(--ink-3);
    }

    .more {
      padding-block: 0.25rem;
      font-weight: 500;

      &:hover {
        color: var(--ink);
      }
    }

    .note button {
      margin-inline-start: 0.5rem;
      font-weight: 550;
      color: var(--ink);
      text-decoration: underline;
      text-underline-offset: 0.2em;
    }

    .note[data-failed] {
      color: var(--danger);
    }

    blockquote {
      max-height: 4.5em;
      margin-block-end: var(--space-2);
      padding-inline-start: 0.75rem;
      overflow: hidden;
      box-shadow: inset 2px 0 0 var(--faint);
      font-size: var(--text-sm);
      white-space: pre-wrap;
      color: var(--ink-2);
    }

    .mentions {
      display: flex;
      flex-wrap: wrap;
      gap: 0.25rem;
      margin: 0.375rem 0 0;
      padding: 0;
      list-style: none;

      & li {
        padding: 0 0.375rem;
        border-radius: var(--radius-xs);
        background: var(--well);
        font-size: var(--text-xs);
        line-height: var(--line-sm);
      }
    }

    .editor {
      display: flex;
      flex-direction: column;
      gap: var(--space-2);
    }

    .decide {
      display: flex;
      gap: var(--space-2);
      align-items: center;

      & p {
        flex: 1;
        font-size: var(--text-xs);
        color: var(--ink-3);
      }
    }

    .acts {
      position: absolute;
      inset: auto 0 0.5rem auto;
      display: flex;
      border-radius: var(--radius-sm);
      background: var(--plane);
      opacity: 0;
      transition: opacity var(--time-tint) linear;

      .question:is(:hover, :focus-within) & {
        opacity: 1;
      }
    }
  }
</style>
