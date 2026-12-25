import { m } from '#lib/paraglide/messages.js'
import { chime } from '#lib/utils/chime.js'

import { preferences } from './preferences.svelte.js'

export type NoticeProblem = 'insecure' | 'unsupported' | 'denied'

interface Announcement {
  /**
   * A later one with the same tag takes its place.
   */
  tag: string
  title: string
  kind: 'done' | 'failed' | 'attention'
  text?: string
  /**
   * What it opens.
   */
  path: string
}

const SAY = {
  done: m.notices_done,
  failed: m.notices_failed,
  attention: m.notices_attention,
}

function bodyOf({ kind, text = '' }: Announcement): string {
  const shown = kind === 'done' && preferences.all.notifyPreview
  return (shown && text.slice(0, 180)) || SAY[kind]()
}

type Standing = NotificationPermission | 'insecure' | 'unsupported'

function standing(): Standing {
  if (!isSecureContext) return 'insecure'
  return 'Notification' in globalThis
    ? Notification.permission
    : 'unsupported'
}

/**
 * Tells the user something while they look elsewhere, in the ways they
 * chose and as far as the browser allows.
 */
class Notices {
  #standing = $state<Standing>(standing())

  readonly problem = $derived.by<NoticeProblem | undefined>(() => {
    const now = this.#standing
    return now === 'granted' || now === 'default' ? undefined : now
  })

  /**
   * Permission can be taken back at any time, in the browser's settings.
   */
  readonly on = $derived(
    preferences.all.notify && this.#standing === 'granted',
  )

  check() {
    this.#standing = standing()
  }

  async turn(on: boolean) {
    if (on && !this.problem) await Notification.requestPermission()
    this.check()
    preferences.set('notify', on && this.#standing === 'granted')
  }

  async announce(news: Announcement) {
    if (preferences.all.notifySound) chime()
    this.check()
    if (this.on) await this.#show(news)
  }

  /**
   * A service worker can show it on a phone too, and still answers when the
   * page is gone. There is none in development.
   */
  async #show(news: Announcement) {
    const options = {
      tag: news.tag,
      body: bodyOf(news),
      icon: '/brand/nanobot_icon_192.png',
      data: { path: news.path },
    }
    // Some browsers take it away in private windows.
    const { serviceWorker } = navigator as Partial<Navigator>
    const worker = await serviceWorker?.getRegistration()
    if (worker?.active) {
      await worker.showNotification(news.title, options)
      return
    }
    const notice = new Notification(news.title, options)
    notice.addEventListener('click', () => {
      window.focus()
      window.postMessage({ open: news.path }, location.origin)
      notice.close()
    })
  }
}

export const notices = new Notices()
