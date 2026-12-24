<script lang="ts">
  import { goto } from '$app/navigation'
  import { page } from '$app/state'
  import { SvelteSet } from 'svelte/reactivity'

  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { announce } from '#lib/utils/announce.js'
  import { topicLink } from '#lib/utils/links.js'

  const host = getHost()
  const working = new SvelteSet<string>()

  function isWatched(chatId: string): boolean {
    return document.hasFocus() && page.params.id === chatId
  }

  function tell(chatId: string) {
    if (isWatched(chatId)) return
    const { answer, outcome } = host().thread(chatId).last ?? {}
    announce({
      tag: chatId,
      title: titleOf(chatId),
      failed: outcome === 'failed',
      text: answer?.text,
      onOpen: () => void goto(topicLink(chatId)),
    })
  }

  function titleOf(chatId: string): string {
    return host().topics.byChat.get(chatId)?.title ?? m.topic_untitled()
  }

  $effect(() =>
    host().gateway.running.on((chatId) => {
      if (host().run(chatId).active) working.add(chatId)
      else if (working.delete(chatId)) tell(chatId)
    }),
  )
</script>
