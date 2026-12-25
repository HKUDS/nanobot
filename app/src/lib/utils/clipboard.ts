import { m } from '#lib/paraglide/messages.js'
import { toastStore } from '#lib/state/toast.svelte.js'

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    toastStore.push({ title: m.problem_copy(), tone: 'danger' })
    return false
  }
}
