export type ToastTone =
  | 'neutral'
  | 'info'
  | 'success'
  | 'warning'
  | 'danger'

export interface ToastAction {
  label: string
  onClick: () => void
}

export interface ToastInput {
  id?: string
  title: string
  description?: string
  tone?: ToastTone
  durationMs?: number
  persistent?: boolean
  action?: ToastAction
  /**
   * The user closed it, rather than it going away.
   */
  onDismiss?: () => void
}

export interface ToastRecord {
  id: string
  title: string
  description?: string
  tone: ToastTone
  persistent: boolean
  action?: ToastAction
  onDismiss?: () => void
}

const DEFAULT_DURATION_MS = 4500

class ToastStore {
  items = $state<ToastRecord[]>([])
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private sequence = 0

  push(input: ToastInput): string {
    const record = this.buildRecord(input)
    this.upsert(record)
    if (!record.persistent) {
      this.scheduleDismiss(
        record.id,
        input.durationMs ?? DEFAULT_DURATION_MS,
      )
    }
    return record.id
  }

  private buildRecord(input: ToastInput): ToastRecord {
    return {
      id: input.id ?? this.nextId(),
      title: input.title,
      description: input.description,
      tone: input.tone ?? 'neutral',
      persistent: input.persistent ?? false,
      action: input.action,
      onDismiss: input.onDismiss,
    }
  }

  dismiss(id: string): void {
    this.clearTimer(id)
    this.items = this.items.filter((item) => item.id !== id)
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.items = []
  }

  private upsert(record: ToastRecord): void {
    this.clearTimer(record.id)
    const index = this.items.findIndex((item) => item.id === record.id)
    if (index >= 0) {
      this.items[index] = record
      return
    }
    this.items.push(record)
  }

  private scheduleDismiss(id: string, delay: number): void {
    const timer = setTimeout(() => {
      this.dismiss(id)
    }, delay)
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
