<script lang="ts">
  import { page } from '$app/state'

  import Panes from '#lib/components/thread/panes.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'

  const host = getHost()

  const chatId = $derived(page.params.id ?? '')
  const topic = $derived(host().topics.byChat.get(chatId))
</script>

<svelte:head>
  <title>{topic?.title ?? m.topic_untitled()} · {m.app_name()}</title>
</svelte:head>

<main><Panes {chatId} /></main>

<style>
  main {
    height: 100%;
    min-height: 0;
  }
</style>
