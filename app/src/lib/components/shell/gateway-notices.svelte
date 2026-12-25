<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'

  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import type { EventOf } from '#lib/types/events.js'
  import type { TriggerCommandResultInfo } from '#lib/types/messages.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { copyText } from '#lib/utils/clipboard.js'
  import { rejectionNote } from '#lib/utils/failure.js'
  import { sandboxReason } from '#lib/utils/sandbox.js'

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
  function tellSignIn(provider: string) {
    const id = `sign-in:${provider}`
    toastStore.push({
      id,
      title: m.notice_sign_in({ name: nameOf(provider) }),
      description: m.notice_sign_in_note(),
      tone: 'warning',
      persistent: true,
      action: {
        label: m.provider_sign_in(),
        onClick: () => {
          toastStore.dismiss(id)
          void goto(resolve('/(app)/settings/models'))
        },
      },
    })
  }

  /**
   * Every command fails for the same reason, so it is said once.
   */
  function tellSandbox(reason: string) {
    toastStore.push({
      id: 'sandbox',
      title: m.notice_sandbox(),
      description: reason,
      tone: 'warning',
      persistent: true,
      action: {
        label: m.notice_sandbox_open(),
        onClick: () => {
          toastStore.dismiss('sandbox')
          void goto(resolve('/(app)/settings/safety'), {
            state: {
              setting: {
                section: m.safety_commands(),
                label: m.safety_launcher(),
                under: m.safety_sandbox(),
              },
            },
          })
        },
      },
    })
  }

  function tellTrigger({ name, command }: TriggerCommandResultInfo) {
    toastStore.push({
      title: m.notice_trigger({ name }),
      description: command,
      tone: 'success',
      persistent: true,
      action: {
        label: m.notice_trigger_copy(),
        onClick: () => void attempt(() => copyText(command)),
      },
    })
  }

  function hearMessage({
    command_result: result,
    tool_events: tools = [],
  }: EventOf<'message'>) {
    if (result?.command === '/trigger') tellTrigger(result.trigger)
    const reason = tools
      .map(({ error_code: code = '' }) => sandboxReason(code))
      .find(Boolean)
    if (reason) tellSandbox(reason)
  }

  $effect(() =>
    host().gateway.news.on((event) => {
      if (event.event === 'message') hearMessage(event)
      if (event.event !== 'turn_model_updated') return
      if (event.reauth_provider) tellSignIn(event.reauth_provider)
    }),
  )

  /**
   * What was refused is told where it was asked. This is for the rest.
   */
  $effect(() =>
    host().gateway.rejected.on(({ turnId, reason, detail }) => {
      if (turnId) return
      toastStore.push({
        title: rejectionNote(detail, reason),
        tone: 'warning',
      })
    }),
  )
</script>
