import type { SessionAutomationJob } from './automations.js'

export interface SessionDeleteResult {
  deleted: boolean
  blocked_by_automations?: boolean
  automations?: SessionAutomationJob[]
}

export interface ActiveDialogueRow {
  key: string
  sequence: number
  viewed_until_ms: number
  active_until_ms: number
  queued: boolean
  unread: boolean
  running: boolean
  recovery: boolean
  pinned: boolean
}

export interface ActiveDialogueIntent {
  viewed?: true
  queued?: boolean
  unread?: boolean
  pinned?: boolean
}
