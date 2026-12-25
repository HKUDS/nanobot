<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import Mic from '@lucide/svelte/icons/mic'
  import type { Snippet } from 'svelte'
  import { tick } from 'svelte'

  import Console from '#lib/components/agent/console.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Tooltip from '#lib/components/ui/tooltip.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { Attacher } from '#lib/state/attacher.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { isShell, NEW } from '#lib/state/post.svelte.js'
  import { problemOf, Recorder } from '#lib/state/recorder.svelte.js'
  import {
    type Suggestion,
    Suggestions,
  } from '#lib/state/suggestions.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import type { Activity } from '#lib/types/agent.js'
  import type { Quote } from '#lib/types/draft.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { messageOf } from '#lib/utils/guard.js'
  import { topicLink } from '#lib/utils/links.js'
  import { namesIn } from '#lib/utils/mentions.js'
  import { isSetUp, readsImages } from '#lib/utils/model.js'
  import { fold, spread } from '#lib/utils/motion.js'

  import type { WorkspaceScopePayload } from '../../../../../packages/client-core/sessions'
  import AddMenu from './add-menu.svelte'
  import GoalStrip from './goal-strip.svelte'
  import ModelMenu from './model-menu.svelte'
  import Pins from './pins.svelte'
  import PlaceMenu from './place-menu.svelte'
  import Queue from './queue.svelte'
  import SuggestionList from './suggestion-list.svelte'
  import VoiceStrip from './voice-strip.svelte'

  interface Props {
    /**
     * The topic written to. Without one, the first message opens it.
     */
    chatId?: string
    activity?: Activity
    /**
     * What the agent is doing, when that cannot be seen elsewhere.
     */
    status?: string
    placeholder?: string
    /**
     * At the top of the page: suggestions open below, and the cat is above.
     */
    high?: boolean
    /**
     * Beside the button that sends.
     */
    actions?: Snippet
    /**
     * On top of everything the console holds.
     */
    top?: Snippet
    /**
     * Goes to where a quote is from.
     */
    onSeek?: (quote: Quote) => void
    onSent?: () => void
    /**
     * Goes to the topic that the first message has opened.
     */
    onOpen?: (chatId: string) => Promise<void>
  }

  let {
    chatId,
    activity = 'idle',
    status = '',
    placeholder = m.compose_placeholder(),
    high = false,
    actions: extra,
    top: above,
    onSeek,
    onSent,
    onOpen = (to) => goto(topicLink(to)),
  }: Props = $props()

  const host = getHost()
  const id = $props.id()

  const post = $derived(host().post)
  const draft = $derived(post.draft(chatId ?? NEW))
  const topic = $derived(host().topics.byChat.get(chatId ?? ''))
  const goal = $derived(chatId ? host().run(chatId).goalState : undefined)
  const suggestions = $derived(new Suggestions(host()))
  const attacher = $derived(
    new Attacher(
      host(),
      () => draft,
      () => chatId,
    ),
  )
  const temporary = $derived(
    chatId ? host().gateway.isTemporary(chatId) : draft.setting.private,
  )
  const shell = $derived(isShell(draft.text))

  const transcription = $derived(host().settings?.transcription)
  const recorder = $derived(
    new Recorder({
      write: (url, ms) => host().gateway.transcribe(url, ms),
      wav: () => transcription?.provider === 'xiaomi_mimo',
      longestMs: () => (transcription?.max_duration_sec ?? 120) * 1000,
      onLimit: () => void writeDown(),
    }),
  )
  const listens = $derived(
    transcription?.enabled === true && transcription.provider_configured,
  )

  let field = $state<HTMLTextAreaElement>()
  let choosing = $state<string>()
  let opening = $state(false)

  const preset = $derived(
    choosing ??
      (chatId ? topic?.session.modelPreset : draft.setting.preset),
  )

  const known = $derived(new Set(suggestions.names))
  const marks = $derived(
    shell
      ? []
      : namesIn(draft.text).filter(({ name, sign }) =>
          known.has(sign + name),
        ),
  )

  const scope = $derived(
    (chatId ? topic?.session.workspaceScope : draft.setting.scope) ??
      host().workspaces?.default_scope,
  )

  export function focus() {
    field?.focus()
  }

  $effect(() => {
    const listening = recorder
    return () => listening.cancel()
  })

  /**
   * Ready to write at once, unless that would raise a keyboard.
   */
  $effect(() => {
    if (matchMedia('(pointer: fine)').matches) field?.focus()
  })

  function look(position: number) {
    suggestions.look(draft.text, position)
  }

  async function write(text: string, caret = text.length) {
    draft.text = text
    await tick()
    field?.focus()
    field?.setSelectionRange(caret, caret)
    look(caret)
  }

  function take(item: Suggestion) {
    const { text, caret } = suggestions.take(item)
    void write(text, caret)
  }

  /**
   * A command stands at the beginning, a name where the caret is.
   */
  function type(sign: string) {
    if (sign === '@' || sign === '$') insert(sign)
    else void write(sign + draft.text.replace(/^[/!]/u, ''), sign.length)
  }

  function insert(sign: string) {
    const at = field?.selectionStart ?? draft.text.length
    const before = draft.text.slice(0, at).replace(/(?<=\S)$/u, ' ')
    const text = before + sign + draft.text.slice(at)
    void write(text, before.length + sign.length)
  }

  const suggestionKeys: Record<string, () => void> = {
    ArrowDown: () => suggestions.move(1),
    ArrowUp: () => suggestions.move(-1),
    Escape: () => suggestions.close(),
    Enter: accept,
    Tab: accept,
  }

  function accept() {
    if (suggestions.current) take(suggestions.current)
  }

  /**
   * A name typed in full is not to be chosen once more.
   */
  function finished(event: KeyboardEvent): boolean {
    return (
      event.key === 'Enter' &&
      suggestions.current?.insert === draft.text.trim()
    )
  }

  function handleKey(event: KeyboardEvent): boolean {
    const act = suggestions.open && suggestionKeys[event.key]
    if (!act || event.shiftKey || finished(event)) return false
    event.preventDefault()
    act()
    return true
  }

  function tooLong(text: string): boolean {
    const limit = host().gateway.limits?.message.max_text_bytes
    const long =
      limit !== undefined && new TextEncoder().encode(text).length > limit
    if (long) {
      toastStore.push({ title: m.compose_too_long(), tone: 'warning' })
    }
    return long
  }

  /**
   * What the chosen model lacks for this message. A command of the shell or
   * of nanobot itself needs none.
   */
  function lacking(): string | undefined {
    const { settings } = host()
    if (/^[/!]/u.test(draft.text)) return undefined
    if (!isSetUp(settings, preset)) return m.compose_no_model()
    const seen = draft.files.some(({ kind }) => kind === 'image')
    return seen && !readsImages(settings, preset)
      ? m.compose_no_images()
      : undefined
  }

  function isAble(): boolean {
    const title = lacking()
    if (title) {
      toastStore.push({
        title,
        tone: 'warning',
        action: {
          label: m.model_manage(),
          onClick: () => void goto(resolve('/(app)/settings/models')),
        },
      })
    }
    return !title
  }

  function send(later: boolean) {
    const message = post.compose(draft)
    if (tooLong(message.text) || !isAble()) return
    if (chatId) deliver(chatId, message, later)
    else void open(message)
  }

  type Written = ReturnType<typeof post.compose>

  function deliver(to: string, message: Written, later: boolean) {
    draft.clear()
    suggestions.close()
    if (post.lifecycleOf(message.text) === 'stop_active_turn') {
      post.stop(to)
      return
    }
    if (later) {
      post.enqueue(to, message)
      return
    }
    const running = activity !== 'idle'
    void post.send(to, message, post.mannerOf(message.text, running))
    onSent?.()
  }

  async function open(message: Written) {
    if (opening) return
    opening = true
    await attempt(async () => {
      const opened = await post.open(message, draft.setting, draft)
      draft.clear()
      draft.setting = { private: false }
      await onOpen(opened)
    }, m.compose_open_failed())
    opening = false
  }

  function choosePreset(preset: string) {
    if (!chatId) {
      draft.setting = { ...draft.setting, preset }
      draft.options = undefined
      return
    }
    const to = chatId
    choosing = preset
    void attempt(
      () => post.choose(to, preset),
      m.model_change_failed(),
    ).then(() => setTimeout(() => (choosing = undefined), 600))
  }

  function moveTo(next: WorkspaceScopePayload) {
    if (chatId) host().gateway.setScope(chatId, next)
    else draft.setting = { ...draft.setting, scope: next }
  }

  function cancelGoal() {
    const to = chatId
    if (!to) return
    void attempt(() => host().gateway.command(to, '/cancel_goal'))
  }

  const problems = {
    blocked: m.voice_blocked,
    missing: m.voice_missing,
    insecure: m.voice_insecure,
    unsupported: m.voice_unsupported,
    short: m.voice_short,
    failed: m.voice_failed,
  }

  function complain(error: unknown) {
    toastStore.push({
      title: problems[problemOf(error)](),
      description: messageOf(error),
      tone: 'warning',
    })
  }

  async function listen() {
    try {
      await recorder.start()
    } catch (error) {
      recorder.cancel()
      complain(error)
    }
  }

  /**
   * Held for longer, it records until it is let go.
   */
  const HELD_MS = 350

  function press({ button, timeStamp }: PointerEvent) {
    if (button !== 0) return
    void listen()
    addEventListener(
      'pointerup',
      (up) => {
        const held = up.timeStamp - timeStamp > HELD_MS
        if (held && recorder.state === 'recording') void writeDown()
      },
      { once: true },
    )
  }

  async function writeDown() {
    try {
      const words = await recorder.finish()
      const text = [draft.text.trimEnd(), words.trim()]
      if (words) await write(text.filter(Boolean).join(' '))
    } catch (error) {
      complain(error)
    }
  }

  function handlePaste(event: ClipboardEvent) {
    if (event.clipboardData && attacher.paste(event.clipboardData)) {
      event.preventDefault()
    }
  }

  export function addFiles(files: FileList) {
    void attacher.add(files)
  }
</script>

<div class="composer" data-high={high || undefined}>
  {#if suggestions.open}
    <SuggestionList id="{id}-list" {suggestions} onTake={take} />
  {/if}

  <Console
    bind:draft={draft.text}
    bind:field
    {activity}
    {status}
    {marks}
    code={shell}
    alone={high}
    shut={temporary}
    filled={draft.files.length > 0 || draft.quotes.length > 0}
    placeholder={
      draft.automation ? m.automation_placeholder() : placeholder
    }
    label={m.compose_label()}
    stand={recorder.state === 'idle' ? undefined : stand}
    onKey={handleKey}
    onCaret={look}
    onPaste={handlePaste}
    onSend={send}
    onStop={() => chatId && post.stop(chatId)}
  >
    {#snippet top()}
      {@render above?.()}
      {#if goal?.active}
        <div transition:fold>
          <GoalStrip {goal} onCancel={cancelGoal} />
        </div>
      {/if}
      {#if chatId}
        <Queue
          {draft}
          onSend={(message) => post.advance(chatId, message)}
          onResume={() => post.resume(chatId)}
        />
      {/if}
      <Pins {draft} {attacher} {onSeek} />
    {/snippet}

    {#snippet tools()}
      <AddMenu
        automation={draft.automation}
        onFiles={addFiles}
        onAutomation={() => {
          draft.automation = true
          field?.focus()
        }}
        onType={type}
      />
      <ModelMenu
        {preset}
        options={draft.options ?? topic?.session.modelOptions}
        fixed={temporary}
        onPreset={choosePreset}
        onOptions={(options) => (draft.options = options)}
      />
      {#if scope && !temporary}
        <div class="ui-slot" transition:spread>
          <PlaceMenu
            {scope}
            settled={chatId !== undefined}
            onScope={moveTo}
          />
        </div>
      {/if}
      <span class="gap"></span>
      {@render extra?.()}
    {/snippet}

    {#snippet actions()}
      {#if listens && recorder.state === 'idle'}
        <div class="ui-slot" transition:spread>
          <Tooltip text={m.voice_start()}>
            {#snippet children(props)}
              <Button
                {...props}
                variant="ghost"
                icon
                aria-label={m.voice_start()}
                onpointerdown={press}
                onclick={({ detail }: MouseEvent) => {
                  // A pointer has begun it already.
                  if (detail === 0) void listen()
                }}
              >
                <Mic size={16} aria-hidden="true" />
              </Button>
            {/snippet}
          </Tooltip>
        </div>
      {/if}
    {/snippet}
  </Console>
</div>

{#snippet stand()}
  <VoiceStrip {recorder} onDone={writeDown} />
{/snippet}

<style>
  @layer components {
    .composer {
      position: relative;
      container: composer / inline-size;
      width: 100%;
    }

    .composer[data-high] > :global(.suggestions) {
      inset: calc(100% + 0.5rem) 0 auto;
    }

    .gap {
      flex: 1;
    }
  }
</style>
