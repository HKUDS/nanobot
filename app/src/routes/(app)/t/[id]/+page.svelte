<script lang="ts">
  import { page } from '$app/state'

  import Page from '#lib/components/shell/page.svelte'
  import Conversation from '#lib/components/thread/conversation.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { Room, setRoom } from '#lib/state/room.svelte.js'

  const host = getHost()

  const chatId = $derived(page.params.id ?? '')
  const room = $derived(new Room(host(), chatId, host().thread(chatId)))
  setRoom(() => room)
</script>

<Page title={room.topic?.title ?? m.topic_untitled()} bare>
  {#key room}<Conversation />{/key}
</Page>
