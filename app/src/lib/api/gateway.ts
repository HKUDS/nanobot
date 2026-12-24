import type {
  BootstrapResponse,
  WebUIIngressLimits,
} from '#lib/types/bootstrap.js'
import type { InboundEvent, Outbound } from '#lib/types/events.js'
import type {
  OutboundCliAppMention,
  OutboundMcpPresetMention,
  OutboundMedia,
  SessionMention,
} from '#lib/types/messages.js'
import { isRecord } from '#lib/utils/guard.js'
import { Signal } from '#lib/utils/signal.js'

import {
  ClientRunLedger,
  type RunEffect,
} from '../../../../packages/client-core/client-run-ledger'
import { ClientStops } from '../../../../packages/client-core/client-stops'
import {
  GatewayConnection,
  type GatewayEvents,
  type GatewaySocket,
} from '../../../../packages/client-core/gateway-connection'
import { GatewayOutbox } from '../../../../packages/client-core/gateway-outbox'
import {
  GatewayRequests,
  type GatewayReply,
} from '../../../../packages/client-core/gateway-requests'
import type {
  SessionModelOptions,
  WorkspaceScopePayload,
} from '../../../../packages/client-core/sessions'
import {
  type AttachmentReference,
  uploadAttachments,
  uploadCapability,
  type UploadCapability,
} from '../../../../packages/client-events/attachments'
import { DeliveryReceipts } from '../../../../packages/client-events/delivery'
import { decodeNotification } from '../../../../packages/client-events/notifications'
import { fetchBootstrap, socketUrl } from './bootstrap.js'
import { Http } from './http.js'
import {
  isSystemTurn,
  newSystemTurnId,
  observe,
  turnIdOf,
} from './observation.js'

type EventOf<K extends InboundEvent['event']> = Extract<
  InboundEvent,
  { event: K }
>
export type CommandReply = EventOf<'message'> | undefined

export interface SendOptions {
  media?: readonly OutboundMedia[]
  cliApps?: readonly OutboundCliAppMention[]
  mcpPresets?: readonly OutboundMcpPresetMention[]
  sessionMentions?: readonly SessionMention[]
  quote?: string
  createAutomation?: boolean
  shell?: boolean
  modelOptions?: SessionModelOptions
  scope?: WorkspaceScopePayload | null
  turnId?: string
  /**
   * The message joins the work already going on.
   */
  supplement?: boolean
  locale?: string
}

/**
 * Something the user sent and the gateway did not take.
 */
export interface Rejection {
  chatId?: string
  turnId?: string
  detail: string
  reason?: string
}

interface PendingCommand {
  chatId: string
  settle: (reply: CommandReply) => void
  fail: (error: Error) => void
}

function schedule(delayMs: number, run: () => void) {
  const timer = setTimeout(run, delayMs)
  return () => {
    clearTimeout(timer)
  }
}

function openSocket(url: string, events: GatewayEvents): GatewaySocket {
  const socket = new WebSocket(url)
  socket.onopen = () => {
    events.opened()
  }
  socket.onmessage = ({ data }) => {
    if (typeof data === 'string') events.message(data)
  }
  socket.onerror = () => {
    events.error()
  }
  socket.onclose = ({ code }) => {
    events.closed(code)
  }
  return {
    get writable() {
      return socket.readyState === WebSocket.OPEN
    },
    send: (data) => {
      socket.send(data)
    },
    close: () => {
      socket.onopen = null
      socket.onmessage = null
      socket.onerror = null
      socket.onclose = null
      socket.close()
    },
  }
}

function filled<T>(items: readonly T[] | undefined): T[] | undefined {
  return items?.length ? [...items] : undefined
}

function parse(data: string): InboundEvent | undefined {
  try {
    const value: unknown = JSON.parse(data)
    const known = isRecord(value) && decodeNotification(value) !== null
    return known ? (value as unknown as InboundEvent) : undefined
  } catch {
    return undefined
  }
}

const AUTOMATION = { intent: 'create_automation' as const }
const SHELL = { user_shell: true as const }

const REPLIES = new Set([
  'webui_response',
  'transcription_result',
  'transcription_error',
])

function detailOf({
  detail,
  reason,
}: {
  detail?: string
  reason?: string
}) {
  return [detail, reason].filter(Boolean).join(': ') || 'server error'
}

/**
 * One gateway: its socket, what is being asked of it, and what is running
 * there. It knows nothing of the interface.
 */
export class Gateway {
  readonly http: Http
  readonly runs = new ClientRunLedger()
  readonly stops: ClientStops

  readonly status = new Signal<string>()
  /**
   * Every event that belongs to one topic, in order.
   */
  readonly thread = new Signal<{ chatId: string; event: InboundEvent }>()
  readonly news = new Signal<InboundEvent>()
  readonly running = new Signal<string>()
  readonly rejected = new Signal<Rejection>()
  readonly renewed = new Signal<BootstrapResponse>()

  bootstrap: BootstrapResponse
  readonly #secret: string
  readonly #connection: GatewayConnection
  readonly #outbox: GatewayOutbox
  readonly #requests: GatewayRequests
  readonly #receipts = new DeliveryReceipts()
  readonly #commands = new Map<string, PendingCommand>()
  readonly #known = new Set<string>()
  readonly #temporary = new Set<string>()
  #upload: UploadCapability | null = null

  constructor(
    readonly base: string,
    secret: string,
    bootstrap: BootstrapResponse,
  ) {
    this.#secret = secret
    this.bootstrap = bootstrap
    this.http = new Http(base, () => this.bootstrap.api_token ?? '')
    this.#connection = new GatewayConnection(
      {
        open: (events) =>
          openSocket(socketUrl(this.bootstrap, this.base), events),
        schedule,
        refresh: () => this.#refresh(),
      },
      {
        opened: () => {
          this.#opened()
        },
        message: (data) => {
          this.#receive(data)
        },
        disconnected: (retrying, code) => {
          this.#lost(retrying, code)
        },
      },
    )
    this.#connection.subscribe(() => {
      this.status.emit(this.state)
    })
    const fits = (data: string) => this.#fits(data)
    this.#outbox = new GatewayOutbox(this.#connection, this.runs, {
      fits,
      effects: (effects) => {
        this.#apply(effects)
      },
      submitted: ({ chat_id: chatId }) => {
        if (!this.#temporary.has(chatId)) this.#known.add(chatId)
      },
      tooBig: (chatId, turnId) => {
        this.#reject({ chatId, turnId, detail: 'message_too_big' })
      },
    })
    this.#requests = new GatewayRequests(this.#connection, {
      requestId: () => crypto.randomUUID(),
      schedule,
      fits,
      written: () => {
        this.#outbox.otherWritten()
      },
    })
    this.stops = new ClientStops(this.runs, this.#connection, schedule)
  }

  get state() {
    return this.#connection.getSnapshot()
  }

  get limits(): WebUIIngressLimits | undefined {
    return this.bootstrap.limits
  }

  get capabilities(): ReadonlySet<string> {
    return new Set(this.bootstrap.terminal?.webui?.capabilities)
  }

  connect() {
    this.#connection.connect()
  }

  reconnect() {
    this.#connection.reconnectNow()
  }

  close() {
    this.#connection.close()
  }

  /**
   * Changes something on the gateway and waits for its answer.
   */
  mutate<T = unknown>(
    action: string,
    payload: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    return this.#requests.requestMutation<T>(action, payload, timeoutMs)
  }

  transcribe(dataUrl: string, durationMs: number): Promise<string> {
    return this.#requests.transcribeAudio(dataUrl, { durationMs })
  }

  createChat(scope?: WorkspaceScopePayload | null): Promise<string> {
    return this.#requests.createChat({
      type: 'new_chat',
      ...(scope ? { workspace_scope: scope } : {}),
    })
  }

  createTemporaryChat(): Promise<string> {
    return this.#requests.createChat({ type: 'new_temporary_chat' })
  }

  forkChat(
    source: string,
    beforeUserIndex: number,
    title?: string,
  ): Promise<string> {
    return this.#requests.createChat(
      {
        type: 'fork_chat',
        source_chat_id: source,
        before_user_index: beforeUserIndex,
        ...(title ? { title } : {}),
      },
      20_000,
    )
  }

  isTemporary(chatId: string): boolean {
    return this.#temporary.has(chatId)
  }

  discardTemporary(chatId: string) {
    if (!this.#temporary.has(chatId)) return
    this.#write({ type: 'discard_temporary_chat', chat_id: chatId })
    this.forget(chatId)
  }

  forget(chatId: string) {
    this.#temporary.delete(chatId)
    this.#known.delete(chatId)
    this.#outbox.discard(chatId)
    this.#apply(this.runs.transition({ kind: 'forget', chatId }))
  }

  attach(chatId: string) {
    if (this.#temporary.has(chatId)) return
    this.#known.add(chatId)
    this.#write({ type: 'attach', chat_id: chatId, include_streams: true })
  }

  setScope(chatId: string, scope: WorkspaceScopePayload) {
    this.#known.add(chatId)
    this.#outbox.setWorkspaceScope(chatId, scope)
  }

  write(frame: Outbound) {
    this.#write(frame)
  }

  stop(chatId: string) {
    this.stops.request(chatId, (command) =>
      this.#submit(chatId, command, { supplement: true }),
    )
  }

  /**
   * Sends a message. The promise settles once the gateway has taken it when
   * there is something to lose (files, a shell command), and at once
   * otherwise: a plain message waits in the outbox through a lost
   * connection.
   */
  async send(chatId: string, content: string, options: SendOptions = {}) {
    const sent = { turnId: crypto.randomUUID(), ...options }
    if (options.media || options.shell) {
      await this.#sendConfirmed(chatId, content, sent)
    } else if (!this.#submit(chatId, content, sent)) {
      throw new Error('not_sent')
    }
  }

  async #sendConfirmed(
    chatId: string,
    content: string,
    options: SendOptions & { turnId: string },
  ) {
    const { turnId, media = [] } = options
    try {
      const uploaded = await this.uploadAll(media)
      await this.#receipts.wait(turnId, () => {
        if (!this.#submit(chatId, content, options, uploaded)) {
          throw new Error('not_sent')
        }
      })
    } catch (error) {
      this.#apply(this.runs.transition({ kind: 'reject', chatId, turnId }))
      throw error
    }
  }

  uploadAll(
    media: readonly OutboundMedia[],
  ): Promise<AttachmentReference[]> {
    const capability = this.#upload
    const session = this.#connection.writableSession
    return uploadAttachments(
      media,
      capability,
      new URL(this.base || '/', location.href).href,
      () =>
        session !== undefined &&
        this.#connection.writableSession === session &&
        this.#upload === capability,
    )
  }

  /**
   * Runs a slash command on the side and hands back its answer, without
   * leaving a trace in the topic.
   */
  command(
    chatId: string,
    command: string,
    options: SendOptions = {},
  ): Promise<CommandReply> {
    const turnId = newSystemTurnId()
    return new Promise((resolve, reject) => {
      const cancel = schedule(8000, () => {
        this.#settle(turnId, new Error('timeout'))
      })
      this.#commands.set(turnId, {
        chatId,
        settle: (reply) => {
          cancel()
          resolve(reply)
        },
        fail: (error) => {
          cancel()
          reject(error)
        },
      })
      if (!this.#submit(chatId, command, { ...options, turnId })) {
        this.#settle(turnId, new Error('not_sent'))
      }
    })
  }

  #settle(turnId: string, result: CommandReply | Error) {
    const pending = this.#commands.get(turnId)
    if (!pending) return
    this.#commands.delete(turnId)
    this.#outbox.discard(pending.chatId, turnId)
    if (result instanceof Error) pending.fail(result)
    else pending.settle(result)
  }

  #submit(
    chatId: string,
    content: string,
    options: SendOptions,
    media?: readonly AttachmentReference[],
  ): boolean {
    const frame = {
      type: 'message' as const,
      chat_id: chatId,
      content,
      media: filled(media),
      cli_apps: filled(options.cliApps),
      mcp_presets: filled(options.mcpPresets),
      session_mentions: filled(options.sessionMentions),
      quoted_context: options.quote,
      ...(options.createAutomation ? AUTOMATION : {}),
      ...(options.shell ? SHELL : {}),
      model_options: this.#modelOptions(chatId, options),
      workspace_scope: options.scope ?? undefined,
      turn_id: options.turnId,
      webui: true as const,
      locale: options.locale,
    }
    return this.#outbox.send(frame, this.#role(options))
  }

  /**
   * Neither a shell command nor a topic that is not kept takes any.
   */
  #modelOptions(chatId: string, { shell, modelOptions }: SendOptions) {
    return shell || this.#temporary.has(chatId) ? undefined : modelOptions
  }

  #role({ turnId, supplement }: SendOptions) {
    if (isSystemTurn(turnId)) return 'system'
    return supplement ? 'supplement' : 'candidate-owner'
  }

  #fits(data: string): boolean {
    const limit = this.limits?.transport.max_frame_bytes
    return (
      limit === undefined || new TextEncoder().encode(data).length <= limit
    )
  }

  #write(frame: Outbound) {
    if (this.#connection.send(JSON.stringify(frame))) {
      this.#outbox.otherWritten()
    }
  }

  #refresh() {
    const controller = new AbortController()
    const done = fetchBootstrap(
      this.base,
      this.#secret,
      controller.signal,
    ).then((body) => {
      if (controller.signal.aborted) return
      this.bootstrap = body
      this.renewed.emit(body)
    })
    return {
      done,
      cancel: () => {
        controller.abort()
      },
    }
  }

  /**
   * Gets new tokens before the old ones expire.
   */
  async renew() {
    await this.#refresh().done
  }

  #opened() {
    for (const chatId of this.#known) this.attach(chatId)
    this.#requests.opened()
    this.#outbox.opened()
  }

  #lost(retrying: boolean, code?: number) {
    this.#upload = null
    this.#receipts.close()
    for (const chatId of this.#temporary) this.forget(chatId)
    this.#requests.disconnected(retrying)
    for (const turnId of this.#commands.keys()) {
      this.#settle(turnId, new Error('disconnected'))
    }
    this.#outbox.disconnected(code)
  }

  #receive(data: string) {
    const event = parse(data)
    if (!event) return
    if (REPLIES.has(event.event)) {
      this.#requests.reply(event as GatewayReply)
    } else if (!this.#answersRequest(event)) {
      this.#track(event)
    }
  }

  /**
   * An error that names a request belongs to whoever made it.
   */
  #answersRequest(event: InboundEvent): boolean {
    if (event.event !== 'error' || event.request_id === undefined) {
      return false
    }
    this.#requests.chatError(event.request_id, detailOf(event))
    return true
  }

  #track(event: InboundEvent) {
    this.#receipts.event(event)
    if (!this.#notice(event)) return
    const turnId = turnIdOf(event)
    if (turnId && isSystemTurn(turnId)) this.#answer(turnId, event)
    else this.#deliver(event)
  }

  /**
   * Updates what is running, and says whether the event still counts.
   */
  #notice(event: InboundEvent): boolean {
    const seen = observe(event)
    if (!seen) return true
    const { effects, forward } = this.runs.observe(seen)
    this.#apply(effects)
    return forward !== 'drop'
  }

  #answer(turnId: string, event: InboundEvent) {
    if (event.event === 'error') {
      this.#settle(turnId, new Error(detailOf(event)))
    } else if (event.event === 'message') {
      this.#settle(turnId, event)
    } else if (event.event === 'turn_end') {
      this.#settle(turnId, undefined)
    }
  }

  readonly #own: {
    [K in InboundEvent['event']]?: (event: EventOf<K>) => void
  } = {
    attached: this.#attached.bind(this),
    error: this.#failed.bind(this),
    history_invalidated: ({ chat_id: chatId }) => {
      this.#outbox.discard(chatId)
      this.#apply(this.runs.transition({ kind: 'forget', chatId }))
    },
    ready: (event) => {
      this.#upload = uploadCapability(event.upload)
    },
  }

  #deliver(event: InboundEvent) {
    const own = this.#own[event.event] as
      | ((event: InboundEvent) => void)
      | undefined
    if (own) own(event)
    this.news.emit(event)
    if ('chat_id' in event && event.chat_id) {
      this.thread.emit({ chatId: event.chat_id, event })
    }
  }

  #failed(event: EventOf<'error'>) {
    this.rejected.emit({
      chatId: event.chat_id,
      turnId: event.turn_id,
      detail: event.detail ?? 'error',
      reason: event.reason,
    })
  }

  #attached(event: EventOf<'attached'>) {
    const chatId = event.chat_id
    if (event.temporary) this.#temporary.add(chatId)
    else this.#known.add(chatId)
    this.#requests.attached(event.request_id, chatId)
    if (Array.isArray(event.live_turn_ids)) {
      this.#apply(
        this.runs.transition({
          kind: 'reattach',
          chatId,
          liveTurnIds: event.live_turn_ids,
        }),
      )
    }
  }

  #reject(rejection: Rejection) {
    const { turnId } = rejection
    if (turnId && isSystemTurn(turnId)) {
      this.#settle(turnId, new Error(rejection.detail))
    } else {
      this.rejected.emit(rejection)
    }
  }

  #apply(effects: readonly RunEffect[]) {
    for (const effect of effects) {
      if (effect.kind === 'discard-send') {
        this.#outbox.discard(effect.chatId, effect.turnId)
      } else {
        this.running.emit(effect.chatId)
      }
    }
  }
}
