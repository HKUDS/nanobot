import { isRecord } from './guard.js'

/**
 * Reads what this browser remembers. It may hold nothing, something older,
 * or something else entirely, so only values of the expected kind are
 * used.
 */
export function recall<T extends object>(
  key: string,
  fallback: T,
  store = localStorage,
): T {
  try {
    const saved: unknown = JSON.parse(store.getItem(key) ?? 'null')
    if (!isRecord(saved)) return fallback
    const valid = Object.entries(fallback).map(([name, value]) => [
      name,
      typeof saved[name] === typeof value ? saved[name] : value,
    ])
    return Object.fromEntries(valid) as T
  } catch {
    return fallback
  }
}

/**
 * A full or private storage only means it is forgotten later. Says whether
 * there was room for it.
 */
export function remember(
  key: string,
  value: unknown,
  store = localStorage,
): boolean {
  try {
    store.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}
