import { m } from '#lib/paraglide/messages.js'

import { messageOf } from './guard.js'

type Problem = Extract<keyof typeof m, `host_error_${string}`>

function isProblem(key: string): key is Problem {
  return key in m
}

/**
 * The gateway answers with a code for what stood in the way.
 */
export function hostProblem(code: string): string {
  const key = `host_error_${code}`
  // oxlint-disable-next-line import/namespace -- checked just before
  return isProblem(key) ? m[key]() : code
}

export function codeOf(error: unknown): string {
  return messageOf(error)
}
