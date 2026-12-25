import { getLocale } from '#lib/paraglide/runtime.js'
import type {
  Manner,
  Message,
  SessionModelOptions,
  Setting,
} from '#lib/types/draft.js'
import type { SlashCommandLifecycle } from '#lib/types/events.js'
import type { Input } from '#lib/types/thread.js'
import { messageOf } from '#lib/utils/guard.js'
import { lasting } from '#lib/utils/lasting.svelte.js'
import {
  appMention,
  namesIn,
  serverMention,
  topicMention,
} from '#lib/utils/mentions.js'
import { joinQuotes } from '#lib/utils/quotes.js'

import { Draft } from './draft.svelte.js'
import type { Host } from './host.svelte.js'
import { blankInput } from './turn.svelte.js'

/**
 * Where the draft of a topic that does not exist yet is kept.
 */
export const NEW = 'new'

const ASIDE = new Set<SlashCommandLifecycle>([
  'side_channel',
  'finalize_active_turn',
])

const KEPT = 20

export function isShell(text: string): boolean {
  return text.startsWith('!')
}

function written(message: Message, turnId: string): Input {
  return {
    ...blankInput(`user:${turnId}`, Date.now()),
    text: message.text,
    delivery: 'sending',
    quote: joinQuotes(message.quotes),
    media: message.files.map(({ kind, name, preview = '' }) => ({
      kind,
      name,
      url: preview,
    })),
    apps: [...message.apps],
    servers: [...message.servers],
    topics: [...message.topics],
  }
}

/**
 * Takes what the user wrote to the gateway: at once, into a running turn,
 * or once that turn is over, whether or not the topic is still on screen.
 */
export class Post {
  readonly #drafts = new Map<string, Draft>()
  /**
   * The latest messages as they were sent, to send one again that never
   * arrived.
   */
  readonly #sent = new Map<string, Message>()

  constructor(private readonly host: Host) {
    host.gateway.running.on((chatId) => {
      if (host.run(chatId).active) this.#drafts.get(chatId)?.wake()
      else this.#next(chatId)
    })
  }

  draft(name: string): Draft {
    const known = this.#drafts.get(name)
    if (known) return known
    const draft = lasting(
      () => new Draft(name, () => !this.host.gateway.isTemporary(name)),
    )
    this.#drafts.set(name, draft)
    if (this.host.run(name).active) draft.wake()
    return draft
  }

  /**
   * Makes a message of the draft, with whoever it mentions.
   */
  compose(draft: Draft): Message {
    const text = draft.text.trim()
    const names = new Set(
      namesIn(text)
        .filter(({ sign }) => sign === '@')
        .map(({ name }) => name),
    )
    const called = ({ name }: { name: string }) =>
      names.has(name.toLowerCase())
    const { catalog, topics } = this.host
    return {
      id: crypto.randomUUID(),
      text,
      files: draft.files,
      quotes: draft.quotes,
      apps: catalog.usableApps.filter(called).map(appMention),
      servers: catalog.usableServers.filter(called).map(serverMention),
      topics: topics.all
        .flatMap((topic) => topicMention(topic) ?? [])
        .filter(called),
      automation: draft.automation,
    }
  }

  /**
   * A command is dealt with beside the conversation, and so is a line for
   * the shell.
   */
  mannerOf(text: string, running: boolean): Manner {
    if (isShell(text) || this.#isAside(text)) return 'aside'
    return running ? 'join' : 'turn'
  }

  #isAside(text: string): boolean {
    const lifecycle = this.lifecycleOf(text)
    return lifecycle !== undefined && ASIDE.has(lifecycle)
  }

  lifecycleOf(text: string): SlashCommandLifecycle | undefined {
    const [name] = text.split(/\s/u, 1)
    return this.host.catalog.commands.current?.find(
      ({ command }) => command === name,
    )?.lifecycle
  }

  async send(chatId: string, message: Message, manner: Manner) {
    const turnId = crypto.randomUUID()
    const thread = this.host.thread(chatId)
    this.#remember(turnId, message)
    thread.write(turnId, written(message, turnId), manner === 'join')
    try {
      await this.host.gateway.send(chatId, message.text, {
        ...this.#extras(message),
        turnId,
        supplement: manner !== 'turn',
        shell: isShell(message.text),
        modelOptions: this.draft(chatId).options,
        locale: getLocale(),
      })
    } catch (error) {
      thread.fail(turnId, messageOf(error))
    }
  }

  #remember(turnId: string, message: Message) {
    this.#sent.set(`user:${turnId}`, message)
    const [oldest] = this.#sent.keys()
    if (oldest && this.#sent.size > KEPT) this.#sent.delete(oldest)
  }

  canRetry(inputId: string): boolean {
    return this.#sent.has(inputId)
  }

  retry(chatId: string, inputId: string) {
    const message = this.#sent.get(inputId)
    if (!message) return
    this.#sent.delete(inputId)
    this.host.thread(chatId).withdraw(inputId.slice('user:'.length))
    const { active } = this.host.run(chatId)
    void this.send(chatId, message, this.mannerOf(message.text, active))
  }

  #extras({ files, apps, servers, topics, ...message }: Message) {
    return {
      media:
        files.length > 0 ? files.map(({ source }) => source) : undefined,
      cliApps: apps,
      mcpPresets: servers,
      sessionMentions: topics,
      quote: joinQuotes(message.quotes),
      createAutomation: message.automation,
    }
  }

  /**
   * Opens a topic with its first message, and says which one it is.
   */
  async open(message: Message, setting: Setting, draft: Draft) {
    const { gateway, topics } = this.host
    const chatId = setting.private
      ? await gateway.createTemporaryChat()
      : await gateway.createChat(setting.scope)
    if (!setting.private) {
      topics.add(chatId, {
        preview: message.text,
        workspaceScope: setting.scope,
        modelPreset: setting.preset,
      })
    }
    this.draft(chatId).options = draft.options
    if (setting.preset) await this.choose(chatId, setting.preset)
    void this.send(chatId, message, this.mannerOf(message.text, false))
    return chatId
  }

  /**
   * Changes the model of a topic.
   */
  async choose(chatId: string, preset: string) {
    const reply = await this.host.gateway.command(
      chatId,
      `/model ${preset}`,
    )
    const result = reply?.command_result
    if (!result || !('switched_preset' in result)) {
      throw new Error(reply?.text)
    }
    this.draft(chatId).options = undefined
    this.host.topics.refresh()
  }

  adjust(chatId: string, options: SessionModelOptions) {
    this.draft(chatId).options = options
  }

  enqueue(chatId: string, message: Message) {
    const draft = this.draft(chatId)
    draft.queue = [...draft.queue, message]
  }

  /**
   * Sends a waiting message now, wherever it stands in the queue.
   */
  advance(chatId: string, message: Message) {
    this.draft(chatId).unqueue(message.id)
    const { active } = this.host.run(chatId)
    void this.send(chatId, message, this.mannerOf(message.text, active))
  }

  /**
   * What waits does not start by itself after something was stopped.
   */
  stop(chatId: string) {
    const draft = this.draft(chatId)
    draft.held = draft.queue.length > 0
    this.host.gateway.stop(chatId)
  }

  resume(chatId: string) {
    this.draft(chatId).held = false
    this.#next(chatId)
  }

  #next(chatId: string) {
    const draft = this.draft(chatId)
    const [message] = draft.queue
    if (!message || draft.held) return
    if (this.host.thread(chatId).last?.outcome === 'failed') {
      draft.held = true
      return
    }
    this.advance(chatId, message)
  }
}
