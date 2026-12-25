import { m } from '#lib/paraglide/messages.js'

import { isRecord } from './guard.js'

/**
 * An object as it is typed. Nothing in it is nothing typed.
 */
export function toJsonText(value: object | null | undefined): string {
  const empty = !value || Object.keys(value).length === 0
  return empty ? '' : JSON.stringify(value, null, 2)
}

/**
 * Makes sure what was typed is an object, and returns it in one line.
 */
export function fromJsonText(text: string): string {
  const value = readJson(text)
  if (!value) throw new Error(m.field_invalid())
  return JSON.stringify(value)
}

/**
 * What was typed, unless it is no object.
 */
export function readJson(
  text: string,
): Record<string, unknown> | undefined {
  const value = text.trim() ? parse(text) : {}
  return isRecord(value) ? value : undefined
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
