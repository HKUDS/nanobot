<script lang="ts">
  import { untrack } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'

  const REPOSITORY = 'https://github.com/HKUDS/nanobot'
  const host = getHost()

  function act(action: 'claim' | 'dismiss') {
    return host().gateway.mutate<{ show: boolean }>(
      `star_prompt.${action}`,
      {},
    )
  }

  function ask() {
    toastStore.push({
      id: 'star',
      title: m.star_title(),
      description: m.star_invitation(),
      persistent: true,
      action: {
        label: m.star_action(),
        onClick: () => {
          window.open(REPOSITORY, '_blank', 'noopener')
          void act('dismiss').catch(() => undefined)
        },
      },
    })
  }

  /**
   * The gateway knows when it is time. It is asked once a visit, and only
   * once the page is up.
   */
  let asked = false
  $effect(() => {
    if (!host().online || asked) return
    asked = true
    act('claim')
      .then(({ show }) => {
        if (show) untrack(ask)
      })
      // It is no loss.
      .catch(() => undefined)
  })
</script>
