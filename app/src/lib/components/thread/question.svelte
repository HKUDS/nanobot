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
  import { canRewrite, editProblem } from '#lib/utils/edit-problem.js'
  import { isComposing } from '#lib/utils/keys.js'
  import { fold, soft } from '#lib/utils/motion.js'
  import { splitQuotes } from '#lib/utils/quotes.js'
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
   * Longer ones are a letter, and not a heading to find it by.
   */
  const HEADING_LENGTH = 180
  const LONG = 900

  let opened = $state(false)
  let editor = $state<HTMLElement>()
  let draft = $derived(input.text)
  let sending = $state(false)
  let problem = $state('')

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
      !input.quote &&
      mentions.length === 0 &&
      (input.text !== '' || input.media.length > 0) &&
      canRewrite(input.text),
  )

  const hasWords = $derived(
    [input.text, input.quote, input.from, ...mentions].some(Boolean),
  )

  const quotes = $derived(input.quote ? splitQuotes(input.quote) : [])

  const empty = $derived(!draft.trim() && input.media.length === 0)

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
    problem = ''
    await tick()
    editor?.querySelector('textarea')?.focus()
  }

  async function rewrite(): Promise<string> {
    try {
      await room().rewrite(input.id, draft)
      return ''
    } catch (error) {
      void room().thread.read()
      return editProblem(error)
    }
  }

  async function send() {
    if (empty || sending) return
    if (!canRewrite(draft)) {
      problem = m.edit_plain()
      return
    }
    sending = true
    problem = await rewrite()
    sending = false
  }

  function handleKeydown(event: KeyboardEvent) {
    if (isComposing(event)) return
    if (event.key === 'Escape') room().editing = undefined
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  }
</script>

<header
  class="question"
  data-pending={input.delivery === 'sending' || undefined}
  id={input.id}
>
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
  <time
    class="ui-fact"
    datetime={new Date(input.at).toISOString()}
    title={fullTime(input.at)}
  >
    {clockTime(input.at)}
  </time>
  <div class="body">
    {#if editing}
      <div class="editor" in:soft bind:this={editor}>
        <Textarea
          bind:value={draft}
          aria-label={m.input_edit()}
          onkeydown={handleKeydown}
        />
        <div class="decide">
          <p role="status" data-problem={problem || undefined}>
            {problem || m.input_edit_hint()}
          </p>
          <Button onclick={() => (room().editing = undefined)}>
            {m.ui_cancel()}
          </Button>
          <Button
            variant="primary"
            disabled={sending || empty}
            onclick={send}
          >
            {m.input_send()}
          </Button>
        </div>
      </div>
    {:else if hasWords}
      <div class="bubble">
        {#if input.from}
          <p class="from">
            {m.input_from({ name: input.from.session.name })}
          </p>
        {/if}
        {#each quotes as quote, index (index)}
          <button
            type="button"
            class="quote"
            data-quoted
            aria-label={m.quote_open({ number: index + 1 })}
            onclick={() => room().goToQuote({ text: quote }, input.id)}
          >
            {#if quotes.length > 1}
              <span class="number">{index + 1}</span>
            {/if}
            <span class="words">{quote}</span>
          </button>
        {/each}
        {#if input.text}
          <svelte:element
            this={heading && !joined ? 'h2' : 'p'}
            class="text"
            data-quotable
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
            {#each mentions as mention, index (index)}
              <li>{mention}</li>
            {/each}
          </ul>
        {/if}
      </div>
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
</header>

<style>
  @layer components {
    /* Yours stands on the right, and the answer below it on the left. */
    .question {
      display: flex;
      gap: var(--space-2);
      align-items: end;
      justify-content: end;
      padding-block: var(--space-5) var(--space-3);
    }

    .question > time {
      padding-block-end: 0.5rem;
      white-space: nowrap;
    }

    .bubble {
      max-width: 100%;
      padding: 0.5rem 0.875rem;
      border-radius: var(--radius-xl);
      background: var(--well);
      backdrop-filter: var(--frost);
    }

    .text {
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
      font-weight: inherit;
    }

    .body {
      display: flex;
      flex-direction: column;
      gap: var(--space-2);
      align-items: end;
      min-width: 0;
      max-width: min(80%, 36rem);

      &:has(> .editor) {
        flex: 1;
      }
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

    .quote {
      display: flex;
      gap: 0.375rem;
      align-items: baseline;
      margin-block-end: var(--space-2);
      padding-inline-start: 0.625rem;
      box-shadow: inset 2px 0 0 var(--ember);
      font-size: var(--text-sm);
      text-align: start;
      color: var(--ink-2);
      cursor: default;

      &:hover {
        color: var(--ink);
      }
    }

    .number {
      flex: none;
      font-size: var(--text-xs);
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: var(--ember-text);
    }

    .words {
      display: -webkit-box;
      overflow: hidden;
      overflow-wrap: anywhere;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 3;
      line-clamp: 3;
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
      width: 100%;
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

        &[data-problem] {
          color: var(--danger);
        }
      }
    }

    .acts {
      display: flex;
      flex: none;
      padding-block-end: 0.25rem;
      opacity: 0;
      transition: opacity var(--time-tint) linear;

      .question:is(:hover, :focus-within) & {
        opacity: 1;
      }
    }
  }
</style>
