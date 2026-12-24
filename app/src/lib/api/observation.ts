import type { InboundEvent } from '#lib/types/events.js'

import type { RunObservation } from '../../../../packages/client-core/client-run-ledger'

const SYSTEM_PREFIX = 'webui-system:'

type EventOf<K extends InboundEvent['event']> = Extract<
  InboundEvent,
  { event: K }
>
type Base = Pick<RunObservation, 'chatId' | 'turnId' | 'systemCommand'>
type Observer<K extends InboundEvent['event']> = (
  event: EventOf<K>,
  base: Base,
) => RunObservation | null
type Observers = { [K in InboundEvent['event']]?: Observer<K> }

export function newSystemTurnId(): string {
  return `${SYSTEM_PREFIX}${crypto.randomUUID()}`
}

export function isSystemTurn(turnId: string | null | undefined): boolean {
  return turnId?.startsWith(SYSTEM_PREFIX) ?? false
}

function admission(
  event: EventOf<'message_accepted' | 'user_message'>,
  base: Base,
): RunObservation {
  const starter = event.starts_turn ? event.turn_id : undefined
  const turnId = event.active_turn_id ?? starter
  return {
    ...base,
    kind: event.event === 'user_message' ? 'input' : 'admission',
    ...(turnId ? { owner: { turnId, startedAt: event.started_at } } : {}),
  }
}

function input(event: EventOf<'user_message'>, base: Base) {
  const seen = admission(event, base)
  const fromSession = event.provenance?.session_message !== undefined
  return fromSession && !('owner' in seen)
    ? { ...base, kind: 'activity' as const }
    : seen
}

function goal(
  event: EventOf<'goal_state' | 'turn_end'>,
  base: Base,
): RunObservation {
  return {
    ...base,
    kind: event.event === 'turn_end' ? 'completed' : 'progress',
    goalState:
      typeof event.goal_state?.active === 'boolean'
        ? event.goal_state
        : undefined,
  }
}

function written(
  event: EventOf<'delta' | 'reasoning_delta'>,
  base: Base,
): RunObservation {
  return { ...base, kind: event.text ? 'activity' : 'progress' }
}

const observers: Observers = {
  message_accepted: admission,
  user_message: input,
  goal_state: goal,
  turn_end: goal,
  delta: written,
  reasoning_delta: written,
  goal_status: (event, base) => ({
    ...base,
    kind: 'status',
    activity: event.status,
    startedAt: event.started_at,
  }),
  turn_failure_notice: () => null,
  error: (_, base) => ({ ...base, kind: 'rejection' }),
  stream_end: (_, base) => ({ ...base, kind: 'activity' }),
  message: (_, base) => ({ ...base, kind: 'message' }),
  retry_status: (event, base) => ({
    ...base,
    lifecycleSignal: true,
    kind:
      event.state === 'waiting' || event.state === 'exhausted'
        ? 'activity'
        : 'progress',
  }),
  recovery_state: (event, base) =>
    event.status === 'recovered' && event.reason === 'superseded'
      ? { ...base, kind: 'progress' }
      : { ...base, kind: 'recovery', active: event.status === 'resuming' },
  attached: ({ recovery_state: state }, base) =>
    state && state.status !== 'recovered'
      ? { ...base, kind: 'recovery', active: state.status === 'resuming' }
      : { ...base, kind: 'progress' },
}

export function turnIdOf(event: InboundEvent): string | null {
  return 'turn_id' in event && typeof event.turn_id === 'string'
    ? event.turn_id
    : null
}

/**
 * What one event says about whether a topic is running.
 */
export function observe(event: InboundEvent): RunObservation | null {
  if (!('chat_id' in event) || !event.chat_id) return null
  const turnId = turnIdOf(event)
  const base: Base = {
    chatId: event.chat_id,
    turnId,
    systemCommand: isSystemTurn(turnId),
  }
  const observer = observers[event.event] as
    | Observer<InboundEvent['event']>
    | undefined
  return observer ? observer(event, base) : { ...base, kind: 'progress' }
}
