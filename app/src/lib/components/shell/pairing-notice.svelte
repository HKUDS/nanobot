<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import { untrack } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import type { PairingRequestInfo } from '#lib/types/channels.js'

  const host = getHost()
  const channels = $derived(host().channels)
  /**
   * There they are listed, and can be answered.
   */
  const there = $derived(page.route.id === '/(app)/settings/channels')
  const asked = $derived.by(() => {
    const requests = channels.pairing.current?.requests ?? []
    return there ? [] : requests.map(withName)
  })

  /**
   * Those the user closed. They still wait among the channels.
   */
  const seen = new Set<string>()
  let told: readonly string[] = []

  function withName(request: PairingRequestInfo): PairingRequestInfo {
    const known = channels.find(request.channel)?.display_name
    return known ? { ...request, channel: known } : request
  }

  const idOf = (code: string) => `pairing:${code}`

  /**
   * Letting someone in is not done from here, where the code is easily
   * passed over.
   */
  function tell({ code, channel, sender_id: who }: PairingRequestInfo) {
    toastStore.push({
      id: idOf(code),
      title: m.notice_pairing({ who }),
      description: m.notice_pairing_note({ channel, code }),
      tone: 'info',
      persistent: true,
      action: {
        label: m.notice_pairing_look(),
        onClick: () => void goto(resolve('/(app)/settings/channels')),
      },
      onDismiss: () => seen.add(code),
    })
  }

  function show(requests: readonly PairingRequestInfo[]) {
    const news = requests.filter(({ code }) => !seen.has(code))
    const codes = news.map(({ code }) => code)
    for (const code of told) {
      if (!codes.includes(code)) toastStore.dismiss(idOf(code))
    }
    for (const request of news) tell(request)
    told = codes
  }

  $effect(() => {
    const requests = asked
    untrack(() => show(requests))
  })

  $effect(() => {
    const { gateway } = host()
    const { features, pairing } = channels
    untrack(() => {
      features.want()
      void pairing.load()
    })
    return gateway.news.on(({ event }) => {
      if (event === 'pairing_changed') void pairing.load()
    })
  })
</script>
