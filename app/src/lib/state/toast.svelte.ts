import { untrack } from 'svelte'

export type ToastTone =
  | 'neutral'
  | 'info'
  | 'success'
  | 'warning'
  | 'danger'

interface ToastAction {
  label: string
  onClick: () => void
}

interface ToastInput {
  id?: string
  title: string
  description?: string
  tone?: ToastTone
  durationMs?: number
  persistent?: boolean
  action?: ToastAction
  /**
   * Says no for good, where closing it only says not now.
   */
  refusal?: ToastAction
  /**
   * It was closed or its time was over, and the action was not used.
   */
  onDismiss?: () => void
}

export interface ToastRecord {
  id: string
  title: string
  description?: string
  tone: ToastTone
  persistent: boolean
  durationMs: number
  action?: ToastAction
  refusal?: ToastAction
  onDismiss?: () => void
}

const DEFAULT_DURATION_MS = 4500

/**
 * Whoever tells of something from an effect must not run again because of
 * what else is being told, so only reading `items` is tracked.
 */
class ToastStore {
  items = $state.raw<readonly ToastRecord[]>([])
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private sequence = 0

  push(input: ToastInput): string {
    const record = this.buildRecord(input)
    this.upsert(record)
    this.scheduleDismiss(record)
    return record.id
  }

  private buildRecord(input: ToastInput): ToastRecord {
    return {
      id: input.id ?? this.nextId(),
      title: input.title,
      description: input.description,
      tone: input.tone ?? 'neutral',
      persistent: input.persistent ?? false,
      durationMs: input.durationMs ?? DEFAULT_DURATION_MS,
      action: input.action,
      refusal: input.refusal,
      onDismiss: input.onDismiss,
    }
  }

  dismiss(id: string): void {
    this.clearTimer(id)
    this.items = untrack(() => this.items).filter((item) => item.id !== id)
  }

  /**
   * None goes away while someone may be reading or reaching for it.
   */
  hold(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  release(): void {
    for (const item of this.items) this.scheduleDismiss(item)
  }

  private upsert(record: ToastRecord): void {
    this.clearTimer(record.id)
    const items = untrack(() => this.items)
    const index = items.findIndex(({ id }) => id === record.id)
    this.items = index < 0 ? [...items, record] : items.with(index, record)
  }

  private scheduleDismiss(record: ToastRecord): void {
    const { id, persistent, durationMs, onDismiss } = record
    if (persistent) return
    this.clearTimer(id)
    const timer = setTimeout(() => {
      this.dismiss(id)
      onDismiss?.()
    }, durationMs)
    this.timers.set(id, timer)
  }

  private clearTimer(id: string): void {
    const existing = this.timers.get(id)
    if (!existing) return
    clearTimeout(existing)
    this.timers.delete(id)
  }

  private nextId(): string {
    this.sequence += 1
    return `toast-${this.sequence}`
  }
}

export const toastStore = new ToastStore()
