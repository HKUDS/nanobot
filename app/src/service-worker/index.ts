import { version } from '$app/env'
import { resolve } from '$app/paths'
import { self } from '$app/service-worker'

/**
 * Keeps what has been used once, so that the page opens without the gateway
 * and can say that it is away, and brings people back from a notification.
 * Answers of the gateway itself are never kept.
 */
const CACHE = `nanobot-app-${version}`
const HOME = resolve('')
const LASTING = `${HOME}_app/immutable/`

self.addEventListener('activate', (event) => {
  async function forgetOthers() {
    const names = await caches.keys()
    await Promise.all(
      names
        .filter((name) => name.startsWith('nanobot-') && name !== CACHE)
        .map((name) => caches.delete(name)),
    )
  }
  event.waitUntil(forgetOthers())
})

async function fetchAndKeep(
  request: Request,
  key: Request | string,
): Promise<Response> {
  const response = await fetch(request)
  if (response.ok) {
    const cache = await caches.open(CACHE)
    await cache.put(key, response.clone())
  }
  return response
}

async function openPage(request: Request): Promise<Response> {
  try {
    return await fetchAndKeep(request, HOME)
  } catch (error) {
    const kept = await caches.match(HOME)
    if (kept) return kept
    throw error
  }
}

/**
 * Every address of the app is the same page, and its built files never
 * change under one name.
 */
function answer(request: Request): Promise<Response> | undefined {
  const { pathname } = new URL(request.url)
  if (pathname.startsWith(LASTING)) {
    return caches
      .match(request)
      .then((kept) => kept ?? fetchAndKeep(request, request))
  }
  const isPage =
    request.mode === 'navigate' && !/^\/(?:api|auth|webui)\//.test(pathname)
  return isPage ? openPage(request) : undefined
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  const own = request.url.startsWith(self.location.origin)
  const response =
    own && request.method === 'GET' ? answer(request) : undefined
  if (response) event.respondWith(response)
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const { path } = event.notification.data as { path: string }
  async function open() {
    const [page] = await self.clients.matchAll({ type: 'window' })
    if (!page) {
      await self.clients.openWindow(path)
      return
    }
    page.postMessage({ open: path })
    await page.focus()
  }
  event.waitUntil(open())
})
