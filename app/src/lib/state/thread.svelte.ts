import type { Gateway } from '#lib/api/gateway.js'
import {
  fetchThread,
  fetchWithheld,
  type PageRequest,
} from '#lib/api/thread.js'
import type { WebuiThreadPersistedPayload } from '#lib/types/history.js'
import type { Input } from '#lib/types/thread.js'
import { rejectionNote } from '#lib/utils/failure.js'
import { messageOf } from '#lib/utils/guard.js'

import type { RecoveryState } from '../../../../packages/client-events/notifications'
import { type ThreadEvent, Turn } from './turn.svelte.js'

interface Heard {
  event: ThreadEvent
  at: number
}

/**
 * A message written here, until the stored topic has it too.
 */
interface Local {
  turnId: string
  /**
   * The turn it belongs to, which is its own unless it joined another.
   */
  owner: string
  input: Input
}

function seqOf({ event }: Heard): number {
  return event.turn_seq ?? 0
}

function turnOf(event: ThreadEvent): string | undefined {
  return 'turn_id' in event ? event.turn_id : undefined
}

/**
 * What the gateway tidies while nobody asks belongs after the last turn. It
 * can happen again and again, and is one thing.
 */
function restOf(
  turns: ReadonlyMap<string, Turn>,
  { event, projection_id: id }: ThreadEvent,
): string | undefined {
  if (event !== 'context_compaction') return id
  const last = [...turns.keys()].at(-1)
  return last?.startsWith('rest:') ? last : `rest:${last}`
}

const IGNORED = new Set([
  'attached',
  'goal_state',
  'goal_status',
  'session_updated',
  'message_accepted',
  'error',
  'recovery_state',
])

/**
 * When something is looked for, more is read at once, and not without end.
 */
const BIG_PAGE = 200
const MOST_PAGES = 40

/**
 * A topic as it is shown: what the gateway has stored, and after it what
 * was heard since. Reading it again replaces the first part and keeps from
 * the second only what the first does not say yet.
 */
export class Thread {
  turns = $state.raw<readonly Turn[]>([])
  loading = $state(true)
  loadingEarlier = $state(false)
  problem = $state<string>()
  /**
   * The gateway has nothing under this name. A new topic is not there
   * either until its first message arrives.
   */
  missing = $state(false)
  recovery = $state.raw<RecoveryState>()
  hasEarlier = $state(false)
  /**
   * How many messages the user sent before the first one shown.
   */
  offset = $state(0)

  #stored: ThreadEvent[] = []
  #heard: Heard[] = []
  #locals: Local[] = []
  #revision: string | undefined
  #generation: string | null | undefined
  #before: string | null | undefined
  #reading: AbortController | undefined
  #going: Promise<void> | undefined
  readonly #off: (() => void)[]

  constructor(
    readonly gateway: Gateway,
    readonly chatId: string | null,
    readonly path: string,
  ) {
    this.#off = [
      gateway.thread.on(({ chatId: id, event }) => {
        if (id === this.chatId) this.#hear(event)
      }),
      gateway.rejected.on(({ turnId, reason, detail }) => {
        if (turnId) this.fail(turnId, rejectionNote(detail, reason))
      }),
    ]
  }

  readonly last = $derived(this.turns.findLast(({ resting }) => !resting))

  /**
   * Nothing of it is stored, so there is nothing to read.
   */
  get temporary(): boolean {
    return this.chatId !== null && this.gateway.isTemporary(this.chatId)
  }

  readonly empty = $derived(!this.loading && this.turns.length === 0)

  open() {
    if (this.chatId) this.gateway.attach(this.chatId)
    if (this.temporary) {
      this.loading = false
    } else {
      void this.read()
    }
  }

  /**
   * Stops reading. What was read stays.
   */
  close() {
    this.#reading?.abort()
  }

  dispose() {
    this.close()
    for (const off of this.#off) off()
  }

  /**
   * Reads the end of the topic again.
   */
  async read() {
    this.close()
    const reading = new AbortController()
    this.#reading = reading
    const { signal } = reading
    try {
      const page = await this.#fetch({ revision: this.#revision, signal })
      if (!signal.aborted) this.#take(page)
    } catch (error) {
      if (!signal.aborted) this.problem = messageOf(error)
    } finally {
      if (this.#reading === reading) this.loading = false
    }
  }

  #take(page: WebuiThreadPersistedPayload | null | undefined) {
    this.problem = undefined
    if (page) this.#install(page)
    this.missing = page === null
  }

  earlier(limit?: number): Promise<void> {
    if (!this.#before) return Promise.resolve()
    this.#going ??= this.#goBack(this.#before, limit)
    return this.#going
  }

  async #goBack(before: string, limit?: number) {
    this.loadingEarlier = true
    try {
      const page = await this.#fetch({ before, limit })
      if (page) this.#prepend(page)
    } catch {
      // The place to go on from is gone, so begin again from the end.
      this.#revision = undefined
      await this.read()
    } finally {
      this.loadingEarlier = false
      this.#going = undefined
    }
  }

  /**
   * Goes back until the turn with this message is there.
   */
  async find(messageId: string): Promise<Turn | undefined> {
    if (this.loading) await this.read()
    for (let page = 0; page < MOST_PAGES; page += 1) {
      const turn = this.#holding(messageId)
      if (turn || !this.hasEarlier) return turn
      // Each page begins where the one before it ended.
      // oxlint-disable-next-line no-await-in-loop
      await this.earlier(BIG_PAGE)
    }
    return undefined
  }

  /**
   * An answer is known by its place in the history, and a message by who
   * wrote it.
   */
  #holding(messageId: string): Turn | undefined {
    const stored = this.#stored.find(
      (event) => event.projection_id === messageId,
    )
    const owner = stored && 'turn_id' in stored ? stored.turn_id : undefined
    return this.turns.find(
      ({ id, blocks }) =>
        id === owner || blocks.some((b) => b.id === messageId),
    )
  }

  #prepend(page: WebuiThreadPersistedPayload) {
    this.#stored = [...page.events, ...this.#stored]
    this.#turnPage(page)
    this.#build()
  }

  async reveal(turn: Turn, stepId: string, ref: string) {
    const { events } = await fetchWithheld(
      this.gateway.http,
      this.path,
      ref,
    )
    turn.reveal(stepId, events)
  }

  /**
   * Shows a message at once, before the gateway has answered.
   */
  write(turnId: string, input: Input, joins: boolean) {
    const running = joins
      ? this.turns.findLast((turn) => !turn.ended)
      : null
    const local: Local = { turnId, owner: running?.id ?? turnId, input }
    this.#locals.push(local)
    this.#place(local)
  }

  fail(turnId: string, problem: string) {
    this.#deliver(turnId, 'failed', problem)
    this.#turn(turnId)?.settle('failed')
  }

  /**
   * Takes back a message that never arrived, and gives it to whoever wants
   * to try again.
   */
  withdraw(turnId: string): Input | undefined {
    const local = this.#locals.find((item) => item.turnId === turnId)
    if (!local) return undefined
    this.#locals = this.#locals.filter((item) => item !== local)
    this.turns = this.turns.flatMap((turn) => {
      turn.blocks = turn.blocks.filter(({ id }) => id !== local.input.id)
      return turn.blocks.length > 0 ? [turn] : []
    })
    return local.input
  }

  #fetch(request: PageRequest) {
    return fetchThread(this.gateway.http, this.path, request)
  }

  #turnPage({ page = {} }: WebuiThreadPersistedPayload) {
    this.#before = page.before_cursor
    this.hasEarlier = page.has_more_before === true
    this.offset = page.user_message_offset ?? 0
  }

  #install(page: WebuiThreadPersistedPayload) {
    const kept = this.#overlap(page)
    this.#stored = [...kept, ...page.events]
    this.#revision = page.revision
    this.#generation = page.page?.history_generation
    // Pages already read further back stay, and so does their beginning.
    if (kept.length === 0) this.#turnPage(page)
    this.#build()
    this.#settle(new Set(page.completed_turn_ids))
  }

  #settle(done: ReadonlySet<string>) {
    for (const turn of this.turns) {
      if (done.has(turn.id) && !turn.ended) turn.settle('done')
    }
  }

  /**
   * What was read before the new page begins, if the two still meet.
   */
  #overlap({ events, page }: WebuiThreadPersistedPayload): ThreadEvent[] {
    if (page?.history_generation !== this.#generation) return []
    const first = events.at(0)?.projection_id
    const index = this.#stored.findIndex(
      ({ projection_id: id }) => id !== undefined && id === first,
    )
    return this.#stored.slice(0, Math.max(0, index))
  }

  #build() {
    const turns = new Map<string, Turn>()
    const at = Date.now()
    for (const event of this.#stored) this.#tell(turns, event, at)
    this.#forgetStored(turns)
    for (const { event, at: when } of this.#heard) {
      this.#tell(turns, event, when)
    }
    this.#join(turns)
    this.turns = [...turns.values()]
    for (const local of this.#locals) this.#place(local)
  }

  /**
   * A message that joined a running turn is stored as one of its own, in
   * which nothing ever happens. It is shown where it was read.
   */
  #join(turns: Map<string, Turn>) {
    for (const turn of [...turns.values()].toReversed()) {
      const { host, blocks } = turn
      if (host && blocks.every(({ type }) => type === 'input')) {
        host.turn.blocks = host.turn.blocks.toSpliced(host.at, 0, ...blocks)
        turns.delete(turn.id)
      }
    }
  }

  /**
   * Drops what was heard live and is stored by now.
   */
  #forgetStored(turns: ReadonlyMap<string, Turn>) {
    this.#heard = this.#heard.filter((heard) => {
      const turn = turns.get(turnOf(heard.event) ?? '')
      return seqOf(heard) > (turn?.through ?? 0)
    })
    const stored = new Set(
      [...turns.values()].flatMap(({ inputs }) =>
        inputs.map(({ id }) => id),
      ),
    )
    this.#locals = this.#locals.filter(({ input }) => !stored.has(input.id))
  }

  #tell(turns: Map<string, Turn>, event: ThreadEvent, at: number): boolean {
    const id = turnOf(event) ?? restOf(turns, event) ?? `loose:${at}`
    const known = turns.get(id)
    const turn = known ?? new Turn(id)
    turn.apply(event, at)
    if (known) return false
    turn.beginAfter([...turns.values()].at(-1))
    turns.set(id, turn)
    return true
  }

  #turn(id: string): Turn | undefined {
    return this.turns.findLast((turn) => turn.id === id)
  }

  #hear(event: ThreadEvent) {
    if (event.event === 'message_accepted') this.#accept(event)
    if (event.event === 'attached') this.recovery = event.recovery_state
    if (event.event === 'recovery_state') this.recovery = event
    if (event.event === 'session_updated') this.#refresh(event.scope)
    this.#listen(event)
  }

  #listen(event: ThreadEvent) {
    if (event.event === 'history_invalidated') this.#startOver()
    else if (!IGNORED.has(event.event)) this.#follow(event)
  }

  #refresh(scope: string | undefined) {
    if (scope === 'thread' && !this.temporary) void this.read()
  }

  #startOver() {
    this.#heard = []
    this.#locals = []
    this.#stored = []
    this.#revision = undefined
    void this.read()
  }

  /**
   * Which model answers is told without saying in which turn.
   */
  #placed(event: ThreadEvent): ThreadEvent | undefined {
    if (event.event !== 'turn_model_updated') return event
    const running = this.turns.findLast(({ ended }) => !ended)
    return running && { ...event, turn_id: running.id }
  }

  #follow(heard: ThreadEvent) {
    const event = this.#placed(heard)
    if (!event) return
    const at = Date.now()
    this.#heard.push({ event, at })
    const turns = new Map(this.turns.map((turn) => [turn.id, turn]))
    if (this.#tell(turns, event, at)) this.turns = [...turns.values()]
    if (event.event === 'turn_end') this.recovery = undefined
  }

  #accept(event: Extract<ThreadEvent, { event: 'message_accepted' }>) {
    const { turn_id: id, active_turn_id: active } = event
    const local = this.#locals.find(({ turnId }) => turnId === id)
    if (!local) return
    if (active && active !== local.owner) this.#move(local, active)
    this.#deliver(id, event.waiting_for_model ? 'waiting' : 'sent')
  }

  #move(local: Local, owner: string) {
    this.withdraw(local.turnId)
    const moved = { ...local, owner }
    this.#locals.push(moved)
    this.#place(moved)
  }

  #deliver(turnId: string, delivery: Input['delivery'], problem?: string) {
    const local = this.#locals.find((item) => item.turnId === turnId)
    if (!local) return
    local.input = { ...local.input, delivery, problem }
    this.#turn(local.owner)?.replace<Input>(
      local.input.id,
      () => local.input,
    )
  }

  #place({ owner, input }: Local) {
    const known = this.#turn(owner)
    if (known?.blocks.some(({ id }) => id === input.id)) return
    if (known) {
      const first = known.id === input.id.slice('user:'.length)
      known.blocks = first
        ? [input, ...known.blocks]
        : [...known.blocks, input]
      return
    }
    const turn = new Turn(owner)
    turn.startedAt = input.at
    turn.add(input)
    this.turns = [...this.turns, turn]
  }
}
