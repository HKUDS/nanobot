/**
 * `waiting` is a run that cannot move yet, such as before a retry.
 */
export type Activity = 'idle' | 'thinking' | 'working' | 'waiting'

export interface TraceStep {
  id: string
  state: 'running' | 'done' | 'failed'
  /**
   * Past tense, such as "Read".
   */
  verb: string
  subject?: string
  ms: number
}

export interface ListingLine {
  text: string
  /**
   * `mark` points at the lines being discussed; the rest step back.
   */
  kind?: 'add' | 'remove' | 'mark' | 'command'
  number?: number
}

/**
 * The gateway's subagent task states.
 */
export type SubtaskState =
  | 'queued'
  | 'running'
  | 'stopping'
  | 'done'
  | 'incomplete'
  | 'error'
  | 'cancelled'
  | 'interrupted'

export interface Subtask {
  id: string
  title: string
  state: SubtaskState
  ms: number
  /**
   * What it is doing now, or what it came to.
   */
  note?: string
}

export interface Picture {
  name: string
  alt: string
  /**
   * Leave it out while the image is still being made.
   */
  src?: string
  /**
   * Real pixels, so the space is right before the image arrives.
   */
  width: number
  height: number
}

export type WaitingState = 'waiting' | 'exhausted'
