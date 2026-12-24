import { m } from '#lib/paraglide/messages.js'
import { toastStore } from '#lib/state/toast.svelte.js'

import { messageOf } from './guard.js'

/**
 * Does something that may fail, and says so if it does. Returns whether it
 * went well.
 */
export async function attempt(
  action: () => Promise<unknown>,
  title: string = m.problem_change(),
): Promise<boolean> {
  try {
    await action()
    return true
  } catch (error) {
    toastStore.push({
      title,
      description: messageOf(error),
      tone: 'danger',
    })
    return false
  }
}
