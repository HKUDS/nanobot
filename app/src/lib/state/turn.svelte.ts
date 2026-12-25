import type { InboundEvent } from '#lib/types/events.js'
import type {
  ToolProgressEvent,
  TurnUsage,
  UIFileEdit,
  UIMediaAttachment,
} from '#lib/types/messages.js'
import type {
  Answer,
  Block,
  Input,
  ModelRequest,
  Outcome,
  Step,
  Thought,
  ToolStep,
  TurnFailure,
  Waiting,
  Work,
} from '#lib/types/thread.js'
import { isRecord, isString, update } from '#lib/utils/guard.js'

export type ThreadEvent = InboundEvent & {
  projection_id?: string
  turn_id?: string
  created_at_ms?: number
  turn_seq?: number
  text_from_seq?: number
}
type EventOf<K extends InboundEvent['event']> = Extract<
  ThreadEvent,
  { event: K }
>
type Reducers = {
  [K in InboundEvent['event']]?: (event: EventOf<K>, at: number) => void
}

interface Placement {
  text_from_seq?: number
  turn_seq?: number
  stream_id?: string
}

function asText(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  return isString(value) ? value : JSON.stringify(value, null, 2)
}

/**
 * Arguments may still be on their way, and are then a piece of JSON.
 */
function asArgs(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value
  if (!isString(value)) return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function mediaOf(event: EventOf<'message'>): UIMediaAttachment[] {
  return (event.media_urls ?? []).map(({ url, name, kind = 'file' }) => ({
    url,
    name,
    kind,
  }))
}

const BLANK = {
  text: '',
  delivery: 'sent' as const,
  media: [],
  apps: [],
  servers: [],
  topics: [],
}

export function blankInput(id: string, at: number): Input {
  return { type: 'input', id, at, ...BLANK }
}

function inputOf(
  event: EventOf<'user_message'>,
  at: number,
  id: string,
): Input {
  return update(blankInput(id, at), {
    text: event.text,
    at: event.created_at_ms,
    delivery: event.waiting_for_model ? 'waiting' : undefined,
    media: event.media_urls,
    apps: event.cli_apps,
    servers: event.mcp_presets,
    topics: event.session_mentions,
    quote: event.quoted_context,
    from: event.provenance?.session_message,
  })
}

/**
 * Whether a piece of text is all of the answer so far, more of it, or
 * something that is already there.
 */
function placeOf({ from, through }: Answer, start: number | undefined) {
  if (start === undefined || start > through) return 'more'
  return start <= from ? 'whole' : 'repeat'
}

function pathOf(edit: UIFileEdit): string {
  return edit.absolute_path ?? edit.path
}

/**
 * What was changed, file by file.
 */
export function filesOf(
  steps: readonly Step[],
): ReadonlyMap<string, readonly UIFileEdit[]> {
  const files = new Map<string, UIFileEdit[]>()
  for (const step of steps) {
    const edits = step.type === 'tool' ? step.edits : []
    for (const edit of edits) {
      const path = pathOf(edit)
      files.set(path, [...(files.get(path) ?? []), edit])
    }
  }
  return files
}

function isOpenAnswer(block: Block | undefined): block is Answer {
  return block?.type === 'answer' && block.live
}

function isOpenThought(step: Step | undefined): step is Thought {
  return step?.type === 'thought' && step.state === 'running'
}

const STEP_STATES: Record<string, ToolStep['state']> = {
  start: 'running',
  end: 'done',
  error: 'failed',
}

/**
 * One question and everything it led to. It is told what happened in order,
 * and keeps it as blocks that stay in place, so what is on screen never
 * jumps while the agent is working.
 */
export class Turn {
  blocks = $state.raw<readonly Block[]>([])
  requests = $state.raw<readonly ModelRequest[]>([])
  waiting = $state.raw<Waiting>()
  ended = $state(false)
  /**
   * Not a turn at all, but what the gateway tidied after one.
   */
  resting = $state(false)
  outcome = $state<Outcome>()
  failure = $state.raw<TurnFailure>()
  usage = $state.raw<TurnUsage>()
  window = $state<number>()
  model = $state<string>()
  fallback = $state(false)
  ms = $state(0)
  startedAt = $state(0)

  /**
   * It said something, and goes on to work.
   */
  resuming = $state(false)

  /**
   * How far the turn has been told. Anything up to here is a repeat.
   */
  through = 0

  /**
   * The turn that was still going on when this one began, and how far it
   * had come.
   */
  host: { turn: Turn; at: number } | undefined

  readonly #reducers: Reducers = {
    user_message: this.#input.bind(this),
    message: this.#message.bind(this),
    delta: this.#write.bind(this),
    stream_end: this.#finishAnswer.bind(this),
    reasoning_delta: (event, at) => {
      this.#think(event, event.text, at)
    },
    reasoning_end: this.#finishThought.bind(this),
    file_edit: ({ edits }, at) => {
      this.#edit(edits, at)
    },
    context_compaction: this.#compact.bind(this),
    model_request: this.#request.bind(this),
    retry_status: this.#retry.bind(this),
    turn_model_updated: (event) => {
      this.model = event.model_preset ?? event.model_name
      this.fallback = event.fallback ?? false
    },
    turn_failure_notice: (event) => {
      this.failure = {
        kind: event.failure_kind,
        error: event.failure_error_kind,
      }
    },
    turn_end: this.#end.bind(this),
  }

  constructor(readonly id: string) {}

  readonly inputs = $derived(
    this.blocks.filter((block) => block.type === 'input'),
  )

  readonly lastAnswer = $derived(
    this.blocks.findLast((block) => block.type === 'answer'),
  )

  /**
   * The answer the turn came to. Until it ends, any text may turn out to be
   * said on the way. A step or two may still follow it, such as to note
   * something down.
   */
  readonly answer = $derived.by(() =>
    this.ended ? this.lastAnswer : undefined,
  )

  /**
   * All there is to read.
   */
  readonly body = $derived(
    this.blocks.filter((block) => block.type === 'answer'),
  )

  /**
   * It is saying something, or has just done so and may be done.
   */
  readonly writing = $derived(
    this.blocks.at(-1)?.type === 'answer' && !this.resuming,
  )

  readonly latestWork = $derived(
    this.blocks.findLast((block) => block.type === 'work'),
  )

  readonly steps = $derived(
    this.blocks.flatMap((block) =>
      block.type === 'work' ? block.steps : [],
    ),
  )

  /**
   * The last thing it did, for as long as nothing follows.
   */
  readonly latestStep = $derived.by(() => {
    const last = this.ended ? undefined : this.blocks.at(-1)
    return last?.type === 'work' ? last.steps.at(-1) : undefined
  })

  readonly currentStep = $derived.by(() => {
    const last = this.blocks.at(-1)
    if (last?.type !== 'work') return undefined
    return last.steps.findLast((step) => step.state === 'running')
  })

  readonly edits = $derived(filesOf(this.steps))

  /**
   * Its message has not left this computer, so nobody works on it.
   */
  get unsent(): boolean {
    return (
      this.blocks.length > 0 &&
      this.blocks.every(
        (block) => block.type === 'input' && block.delivery === 'sending',
      )
    )
  }

  workOf(stepId: string): Work | undefined {
    return this.blocks
      .filter((block) => block.type === 'work')
      .find(({ steps }) => steps.some(({ id }) => id === stepId))
  }

  beginAfter(before: Turn | undefined) {
    if (!before || before.ended) return
    this.host = { turn: before, at: before.blocks.length }
  }

  apply(event: ThreadEvent, now: number) {
    const seq = event.turn_seq ?? Infinity
    if (seq <= this.through) return
    this.#reduce(event, event.created_at_ms ?? now)
    if (seq !== Infinity) this.through = seq
  }

  #reduce(event: ThreadEvent, at: number) {
    this.startedAt ||= at
    const reduce = this.#reducers[event.event] as
      | ((event: ThreadEvent, at: number) => void)
      | undefined
    if (reduce) reduce(event, at)
  }

  add(block: Block) {
    this.resuming = false
    this.blocks = [...this.blocks, block]
  }

  replace<T extends Block>(id: string, change: (block: T) => T) {
    this.blocks = this.blocks.map((block) =>
      block.id === id ? change(block as T) : block,
    )
  }

  /**
   * Puts steps where a note about them was.
   */
  reveal(id: string, events: readonly ThreadEvent[]) {
    const hidden = new Turn(this.id)
    for (const event of events) hidden.apply(event, this.startedAt)
    this.blocks = this.blocks.map((block) =>
      block.type === 'work'
        ? {
            ...block,
            steps: block.steps.flatMap((step) =>
              step.id === id ? hidden.steps : [step],
            ),
          }
        : block,
    )
  }

  #input(event: EventOf<'user_message'>, at: number) {
    const id = event.input_id ?? `input:${this.id}:${event.turn_seq ?? at}`
    const input = inputOf(event, at, id)
    if (this.blocks.some((block) => block.id === id)) {
      this.replace<Input>(id, () => input)
    } else {
      this.add(input)
    }
  }

  #message(event: EventOf<'message'>, at: number) {
    if (event.trace_detail) this.#withhold(event.trace_detail, at)
    for (const call of event.tool_events ?? []) this.#call(call, at)
    if (event.kind) this.#remark(event, at)
    else this.#say(event)
  }

  #withhold(
    { ref, traceCount }: { ref: string; traceCount: number },
    at: number,
  ) {
    this.#step({
      type: 'withheld',
      id: `withheld:${ref}`,
      ref,
      count: traceCount,
      state: 'done',
      startedAt: at,
      ms: 0,
    })
  }

  #remark(event: EventOf<'message'>, at: number) {
    if (event.tool_events || event.trace_detail || !event.text) return
    this.#step({
      type: 'remark',
      id: `remark:${this.id}:${event.turn_seq}:${at}`,
      text: event.text,
      state: 'done',
      startedAt: at,
      ms: 0,
    })
  }

  #say(event: EventOf<'message'>) {
    const media = mediaOf(event)
    if (!event.text && media.length === 0) return
    this.#endAside(event)
    if (this.#repeats(event.text, media)) return
    const id = event.projection_id ?? `message:${this.id}:${event.turn_seq}`
    this.add({
      type: 'answer',
      id,
      text: event.text,
      live: false,
      from: 0,
      through: 0,
      plain: event.render_as === 'text',
      aside: event.side_channel,
      media,
      source: event.source,
      sources: event.response_sources,
    })
  }

  /**
   * The reply to a command is all there will be.
   */
  #endAside({ side_channel: aside }: EventOf<'message'>) {
    if (aside && this.requests.length === 0) this.ended = true
  }

  /**
   * Some paths stream an answer and then send it whole.
   */
  #repeats(text: string, media: readonly UIMediaAttachment[]): boolean {
    const last = this.blocks.at(-1)
    if (last?.type !== 'answer' || last.text !== text) return false
    if (media.length > 0) {
      this.replace<Answer>(last.id, (old) => ({
        ...old,
        media: [...media],
      }))
    }
    return true
  }

  #answerFor(event: Placement): Answer {
    const open = this.blocks.at(-1)
    if (isOpenAnswer(open)) return open
    const from = event.turn_seq ?? 0
    const stream = event.stream_id ?? this.id
    const answer: Answer = {
      type: 'answer',
      id: `answer:${stream}:${this.blocks.length}`,
      text: '',
      live: true,
      media: [],
      from,
      through: from,
    }
    this.add(answer)
    return answer
  }

  #write(event: EventOf<'delta'>) {
    if (!event.text) return
    const answer = this.#answerFor(event)
    const place = placeOf(answer, event.text_from_seq)
    if (place === 'repeat') return
    const before = place === 'whole' ? '' : answer.text
    this.#rewrite(answer.id, event, before + event.text)
  }

  #rewrite(
    id: string,
    event: EventOf<'delta' | 'stream_end'>,
    text: string,
  ) {
    this.replace<Answer>(id, (old) =>
      update(old, {
        text,
        through: event.turn_seq,
        source: event.source,
        sources: event.response_sources,
      }),
    )
  }

  #finishAnswer(event: EventOf<'stream_end'>) {
    if (event.text) {
      this.#rewrite(this.#answerFor(event).id, event, event.text)
    }
    if (event.resuming && event.merge_next) return
    this.resuming = event.resuming ?? false
    this.blocks = this.blocks.map((block) =>
      block.type === 'answer' ? { ...block, live: false } : block,
    )
  }

  /**
   * Adds a step, or changes it if it is there. New ones join the work going
   * on now, or begin some after an answer.
   */
  #step<T extends Step>(step: T, change?: (old: T) => T) {
    const owner = this.workOf(step.id)
    if (owner) {
      const steps = owner.steps.map((old) =>
        old.id === step.id && change ? change(old as T) : old,
      )
      this.replace(owner.id, () => ({ ...owner, steps }))
      return
    }
    const last = this.blocks.at(-1)
    if (last?.type === 'work') {
      const steps = [...last.steps, step]
      this.replace(last.id, () => ({ ...last, steps }))
    } else {
      this.add({
        type: 'work',
        id: `work:${this.id}:${step.id}`,
        steps: [step],
      })
    }
  }

  #openThought(): Thought | undefined {
    const last = this.blocks.at(-1)
    const step = last?.type === 'work' ? last.steps.at(-1) : undefined
    return isOpenThought(step) ? step : undefined
  }

  #thoughtId(event: Placement, at: number): string {
    const open = this.#openThought()
    if (open) return open.id
    const from = event.text_from_seq ?? event.turn_seq ?? at
    return `thought:${this.id}:${from}`
  }

  #think(event: Placement, text: string, at: number, whole = false) {
    if (!text) return
    const id = this.#thoughtId(event, at)
    this.#step(
      {
        type: 'thought',
        id,
        text,
        state: 'running',
        startedAt: at,
        ms: 0,
      },
      (old) => ({ ...old, text: whole ? text : old.text + text }),
    )
  }

  #finishThought(event: EventOf<'reasoning_end'>, at: number) {
    if (event.text) this.#think(event, event.text, at, true)
    const open = this.#openThought()
    if (!open) return
    this.#step(open, (old) => ({
      ...old,
      state: 'done',
      ms: Math.max(0, at - old.startedAt),
    }))
  }

  #call(call: ToolProgressEvent, at: number) {
    const { name = '', started_at_ms: startedAt = at } = call
    const state = STEP_STATES[String(call.phase)]
    if (!state) return
    const step: ToolStep = {
      type: 'tool',
      id: `call:${call.call_id}`,
      name,
      args: asArgs(call.arguments),
      result: asText(call.result),
      error: asText(call.error),
      edits: [],
      state,
      startedAt,
      ms: call.elapsed_ms ?? 0,
    }
    this.#step(step, (old) => {
      // An end that arrived first is not undone by a late start.
      if (step.state === 'running') return old
      return update({ ...old, ...step }, { edits: old.edits })
    })
  }

  #edit(edits: readonly UIFileEdit[], at: number) {
    for (const edit of edits) {
      this.#step<ToolStep>(
        {
          type: 'tool',
          id: `call:${edit.call_id}`,
          name: edit.tool,
          args: { path: edit.path },
          edits: [edit],
          state: 'running',
          startedAt: at,
          ms: 0,
        },
        (old) => ({
          ...old,
          edits: [
            ...old.edits.filter(({ path }) => path !== edit.path),
            edit,
          ],
        }),
      )
    }
  }

  #compact(event: EventOf<'context_compaction'>) {
    const id = `compaction:${event.compaction_id}`
    const { phase, reason } = event
    const known = this.blocks.find((block) => block.id === id)
    // One right after another says nothing new.
    const old = known ?? this.blocks.at(-1)
    const block: Block = { type: 'compaction', id, phase, reason }
    if (old?.type === 'compaction') this.replace(old.id, () => block)
    else this.add(block)
    if (event.turn_id) return
    this.resting = true
    this.ended = true
  }

  #request(event: EventOf<'model_request'>, now: number) {
    const { request_id: id, phase } = event
    const known = this.requests.find((request) => request.id === id)
    const request = update<ModelRequest>(known ?? { id, at: now, phase }, {
      phase,
      usage: event.request_usage,
      window: event.context_window_tokens,
      graph: event.context_graph,
    })
    this.requests = known
      ? this.requests.map((old) => (old === known ? request : old))
      : [...this.requests, request]
    this.#count(event)
  }

  #count(event: EventOf<'model_request' | 'turn_end'>) {
    this.usage = event.usage ?? this.usage
    this.window = event.context_window_tokens ?? this.window
  }

  #retry(event: EventOf<'retry_status'>, at: number) {
    if (event.state === 'cleared' || event.state === 'recovered') {
      this.waiting = undefined
      return
    }
    this.waiting = {
      state: event.state,
      attempt: event.attempt,
      attempts: event.max_attempts,
      reason: event.error_kind,
      until:
        event.retry_after_s === undefined
          ? undefined
          : at + event.retry_after_s * 1000,
    }
  }

  #end(event: EventOf<'turn_end'>) {
    const { outcome = 'completed', latency_ms: ms = this.ms } = event
    this.waiting = undefined
    this.outcome = outcome
    this.ms = ms
    this.#count(event)
    if (outcome === 'failed') {
      this.failure = {
        kind: event.failure_kind,
        error: event.failure_error_kind,
        attempts: event.failure_attempts,
        message: event.failure_message,
      }
    }
    this.settle(outcome === 'failed' ? 'failed' : 'done')
  }

  /**
   * Nothing is running any more, whatever was last heard of it.
   */
  settle(as: 'done' | 'failed') {
    this.ended = true
    this.blocks = this.blocks.map((block) => {
      if (block.type === 'answer') return { ...block, live: false }
      if (block.type !== 'work') return block
      const steps = block.steps.map((step) =>
        step.state === 'running' ? { ...step, state: as } : step,
      )
      return { ...block, steps }
    })
  }
}
