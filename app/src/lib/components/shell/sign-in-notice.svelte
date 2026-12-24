<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'

  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'

  const host = getHost()

  function nameOf(provider: string): string {
    const known = host().settings?.providers.find(
      ({ name }) => name === provider,
    )
    return known?.label ?? provider
  }

  /**
   * A model that stepped in hides that the first one is locked out, and it
   * stays so until the user does something about it.
   */
  function tell(provider: string) {
    toastStore.push({
      id: `sign-in:${provider}`,
      title: m.notice_sign_in({ name: nameOf(provider) }),
      description: m.notice_sign_in_note(),
      tone: 'warning',
      persistent: true,
      action: {
        label: m.provider_sign_in(),
        onClick: () => {
          toastStore.dismiss(`sign-in:${provider}`)
          void goto(resolve('/(app)/settings/models'))
        },
      },
    })
  }

  $effect(() =>
    host().gateway.news.on((event) => {
      if (event.event !== 'turn_model_updated') return
      if (event.reauth_provider) tell(event.reauth_provider)
    }),
  )
</script>
