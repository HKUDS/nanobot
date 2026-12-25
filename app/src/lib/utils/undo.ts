import { m } from '#lib/paraglide/messages.js'
import { toastStore } from '#lib/state/toast.svelte.js'

/**
 * Long enough to notice a slip and to reach for the button.
 */
const TIME_MS = 8000

/**
 * Says that something is gone, and gives it back when asked to. Until then
 * nothing has to be lost for good: that is for `lose`, once it is too
 * late.
 */
export function offerUndo({
  title,
  undo,
  lose,
}: {
  title: string
  undo: () => void
  lose?: () => void
}) {
  toastStore.push({
    title,
    durationMs: TIME_MS,
    action: { label: m.ui_undo(), onClick: undo },
    onDismiss: lose,
  })
}
