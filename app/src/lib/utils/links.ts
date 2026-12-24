import { resolve } from '$app/paths'

export function topicLink(chatId: string): string {
  return resolve('/(app)/t/[id]', { id: chatId })
}
