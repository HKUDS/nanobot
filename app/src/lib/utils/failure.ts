import { m } from '#lib/paraglide/messages.js'
import { getLocale } from '#lib/paraglide/runtime.js'
import type { TurnFailure } from '#lib/types/thread.js'

import {
  contextWindowFailureLine,
  nonModelFailureLine,
} from '../../../../packages/client-events/turn-failure'

const TITLES: Record<string, () => string> = {
  authentication: m.failure_key,
  oauth_auth_required: m.failure_key,
  configuration: m.failure_setup,
  rate_limit: m.failure_busy,
  overloaded: m.failure_busy,
  timeout: m.failure_slow,
  connection: m.failure_network,
  unavailable: m.failure_missing,
  unsupported_image: m.failure_image,
  image_request_rejected: m.failure_image,
}

/**
 * What stopped a turn, in plain words.
 */
export function failureTitle(failure: TurnFailure): string {
  const { kind, error } = { kind: 'model', error: '', ...failure }
  if (error === 'context_window_exceeded') {
    return contextWindowFailureLine(getLocale())
  }
  if (kind !== 'model') return nonModelFailureLine(kind, getLocale())
  return (TITLES[error] ?? m.failure_model)()
}

export function failureNote({ attempts }: TurnFailure): string | undefined {
  return attempts && attempts > 1
    ? m.failure_attempts({ count: attempts })
    : undefined
}
