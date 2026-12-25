<script lang="ts">
  import { goto } from '$app/navigation'
  import { page } from '$app/state'
  import { untrack } from 'svelte'
  import { SvelteSet } from 'svelte/reactivity'

  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { notices } from '#lib/state/notices.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { isRecord } from '#lib/utils/guard.js'
  import { topicLink } from '#lib/utils/links.js'

  const host = getHost()
  const working = new SvelteSet<string>()
  /**
   * Topics that wait for the user, and were told about.
   */
  const stuck = new SvelteSet<string>()

  function isWatched(chatId: string): boolean {
    return document.hasFocus() && page.params.id === chatId
  }

  function tell(chatId: string, kind: 'done' | 'failed' | 'attention') {
    if (isWatched(chatId)) return
    const topic = host().topics.byChat.get(chatId)
    void attempt(() =>
      notices.announce({
        tag: chatId,
        title: topic?.title ?? m.topic_untitled(),
        kind,
        text: host().thread(chatId).last?.answer?.text,
        path: topicLink(chatId),
      }),
    )
  }

  $effect(() =>
    host().gateway.running.on((chatId) => {
      if (host().run(chatId).active) {
        working.add(chatId)
      } else if (working.delete(chatId)) {
        const failed = host().thread(chatId).last?.outcome === 'failed'
        tell(chatId, failed ? 'failed' : 'done')
      }
    }),
  )

  $effect(() => {
    const waiting = host()
      .topics.active.filter(({ state }) => state === 'stuck')
      .map(({ chatId }) => chatId)
    untrack(() => {
      for (const chatId of waiting) {
        if (!stuck.has(chatId)) tell(chatId, 'attention')
      }
      stuck.clear()
      for (const chatId of waiting) stuck.add(chatId)
    })
  })

  /**
   * A notification was chosen, here or in the service worker.
   */
  function follow({ data, origin }: MessageEvent) {
    const known = origin === location.origin && isRecord(data)
    const path = known ? data['open'] : undefined
    if (typeof path === 'string' && path.startsWith('/')) void goto(path)
  }

  $effect(() => {
    const { serviceWorker } = navigator as Partial<Navigator>
    serviceWorker?.addEventListener('message', follow)
    return () => serviceWorker?.removeEventListener('message', follow)
  })
</script>

<svelte:window onmessage={follow} onfocus={() => notices.check()} />
