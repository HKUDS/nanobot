import { isRecord } from './guard.js'

/**
 * Reads what this browser remembers. It may hold nothing, something older,
 * or something else entirely, so only values of the expected kind are
 * used.
 */
export function recall<T extends object>(key: string, fallback: T): T {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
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

export function remember(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // A full or private storage only means it is forgotten later.
  }
}
