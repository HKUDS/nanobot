<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'

  const host = getHost()

  const ID = 'connection'
  /**
   * A short break mends itself before anyone needs to know.
   */
  const PATIENCE_MS = 1800

  $effect(() => {
    if (host().online) return
    const timer = setTimeout(() => {
      toastStore.push({
        id: ID,
        title: m.connection_lost(),
        description: m.connection_lost_text(),
        tone: 'warning',
        persistent: true,
        action: {
          label: m.nav_reconnect(),
          onClick: () => host().gateway.reconnect(),
        },
      })
    }, PATIENCE_MS)
    return () => {
      clearTimeout(timer)
      toastStore.dismiss(ID)
    }
  })
</script>
