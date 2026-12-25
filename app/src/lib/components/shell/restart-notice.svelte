<script lang="ts">
  import { untrack } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'

  const host = getHost()
  const ID = 'restart'

  const needed = $derived(host().settings?.requires_restart === true)

  function show(restarting: boolean, asked: boolean) {
    if (!restarting && !asked) {
      toastStore.dismiss(ID)
      return
    }
    toastStore.push({
      id: ID,
      title: restarting ? m.restart_running() : m.restart_needed(),
      persistent: true,
      action: restarting
        ? undefined
        : {
            label: m.restart_now(),
            onClick: () =>
              void attempt(() => host().restart(), m.restart_failed()),
          },
    })
  }

  /**
   * Only a restart that was seen to begin has a length.
   */
  let since = 0

  function time(restarting: boolean) {
    if (restarting) {
      since ||= Date.now()
      return
    }
    if (!since || !host().online) return
    const seconds = Math.round((Date.now() - since) / 1000)
    since = 0
    toastStore.push({ title: m.restart_done({ seconds }), tone: 'success' })
  }

  $effect(() => {
    const { restarting } = host()
    const asked = needed
    untrack(() => {
      show(restarting, asked)
      time(restarting)
    })
  })
</script>
