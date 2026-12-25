import { m } from '#lib/paraglide/messages.js'
import { getLocale } from '#lib/paraglide/runtime.js'
import type { TurnFailure } from '#lib/types/thread.js'

import {
  contextWindowFailureLine,
  nonModelFailureLine,
} from '../../../../packages/client-events/turn-failure'

const TITLES: Record<string, () => string> = {
  authentication: m.failure_key,
  billing: m.failure_billing,
  oauth_auth_required: m.failure_key,
  configuration: m.failure_setup,
  rate_limit: m.failure_busy,
  overloaded: m.failure_busy,
  server: m.failure_server,
  timeout: m.failure_slow,
  connection: m.failure_network,
  unavailable: m.failure_missing,
  unsupported_image: m.failure_image,
  image_request_rejected: m.failure_image,
  empty_final_response: m.failure_empty,
  empty_final_response_length: m.failure_length,
}

const REASONS: Record<string, () => string> = {
  rate_limit: m.retry_busy,
  overloaded: m.retry_busy,
  connection: m.retry_network,
  timeout: m.retry_slow,
  server: m.retry_server,
  unavailable: m.retry_server,
}

/**
 * Why a request has to be made again, in a word or two.
 */
export function retryReason(kind: string): string {
  return (REASONS[kind] ?? m.retry_unknown)()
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

const REJECTIONS: Record<string, () => string> = {
  message_too_big: m.reject_large,
  workspace_scope_rejected: m.reject_place,
  temporary_chat_command_rejected: m.reject_private,
  message_rejected: m.reject_message,
}

/**
 * Why the gateway did not take something. It may say more itself.
 */
export function rejectionNote(detail: string, reason?: string): string {
  const codes = [reason, detail].filter((code) => code !== undefined)
  const known = codes.find((code) => code in REJECTIONS)
  return known ? (REJECTIONS[known]?.() ?? known) : (codes[0] ?? detail)
}

export function failureNote({ attempts }: TurnFailure): string | undefined {
  return attempts && attempts > 1
    ? m.failure_attempts({ count: attempts })
    : undefined
}
