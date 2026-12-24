import { m } from '#lib/paraglide/messages.js'
import { preferences } from '#lib/state/preferences.svelte.js'

import { chime } from './chime.js'

interface Announcement {
  /**
   * A later one with the same tag takes its place.
   */
  tag: string
  title: string
  failed?: boolean
  text?: string
  onOpen?: () => void
}

function bodyOf({ failed, text }: Announcement): string {
  if (failed) return m.notices_failed()
  const shown = preferences.all.notifyPreview ? text : undefined
  return shown?.slice(0, 180) ?? m.notices_done()
}

/**
 * Tells the user something while they look elsewhere, in the ways they
 * chose.
 */
export function announce(news: Announcement) {
  if (preferences.all.notifySound) chime()
  if (!preferences.all.notify || Notification.permission !== 'granted') {
    return
  }
  const notice = new Notification(news.title, {
    tag: news.tag,
    body: bodyOf(news),
    icon: '/favicon.svg',
  })
  notice.onclick = () => {
    window.focus()
    news.onOpen?.()
    notice.close()
  }
}
