import type { Turn } from '#lib/state/turn.svelte.js'
import type { UIFileEdit, UIMediaAttachment } from '#lib/types/messages.js'
import type { Step } from '#lib/types/thread.js'

import { isString } from './guard.js'
import { toolKind } from './tools.js'

export interface ChangedFile {
  path: string
  edits: readonly UIFileEdit[]
  added: number
  deleted: number
}

function sum(edits: readonly UIFileEdit[], side: 'added' | 'deleted') {
  return edits.reduce((total, edit) => total + edit[side], 0)
}

/**
 * Every file the agent wrote, with the latest first.
 */
export function changedFiles(turns: readonly Turn[]): ChangedFile[] {
  const files = new Map<string, UIFileEdit[]>()
  for (const [path, edits] of turns.flatMap((turn) => [...turn.edits])) {
    const before = files.get(path) ?? []
    files.delete(path)
    files.set(path, [...before, ...edits])
  }
  return [...files]
    .map(([path, edits]) => ({
      path,
      edits,
      added: sum(edits, 'added'),
      deleted: sum(edits, 'deleted'),
    }))
    .toReversed()
}

function readPath(step: Step): string[] {
  if (step.type !== 'tool' || toolKind(step.name) !== 'read') return []
  return isString(step.args.path) ? [step.args.path] : []
}

export function readFiles(turns: readonly Turn[]): string[] {
  return [
    ...new Set(turns.flatMap(({ steps }) => steps.flatMap(readPath))),
  ].toReversed()
}

export function mediaIn(turns: readonly Turn[]): UIMediaAttachment[] {
  return turns
    .flatMap(({ blocks }) =>
      blocks.flatMap((block) => ('media' in block ? block.media : [])),
    )
    .toReversed()
}
