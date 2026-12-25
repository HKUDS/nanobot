<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { failureTitle } from '#lib/utils/failure.js'

  import type { RecoveryState } from '../../../../../packages/client-events/notifications'

  const room = getRoom()

  const recovery = $derived.by(() => {
    const state = room().thread.recovery
    const open =
      state?.status === 'awaiting_user' || state?.status === 'failed'
    return open ? state : undefined
  })

  function titleOf(state: RecoveryState): string {
    if (state.reason === 'model_request_failed') {
      return failureTitle({ error: state.failure_error_kind })
    }
    if (state.reason === 'tool_state_unknown') return m.recovery_uncertain()
    return m.recovery_title()
  }

  function decide(
    action: 'continue' | 'dismiss',
    { recovery_id }: RecoveryState,
  ) {
    const { host, chatId, thread } = room()
    thread.recovery = undefined
    void attempt(
      () =>
        host.gateway.mutate(`recovery.${action}`, {
          chat_id: chatId,
          recovery_id,
        }),
      m.recovery_failed(),
    )
  }

  /**
   * Told again whenever another turn needs a decision, and gone as soon as
   * there is none.
   */
  $effect(() => {
    if (!recovery) return
    const state = recovery
    const stuck = state.can_continue === false || state.status === 'failed'
    const id = toastStore.push({
      id: `recovery:${state.recovery_id}`,
      title: titleOf(state),
      description: stuck ? m.recovery_lost() : state.failure_detail,
      tone: 'warning',
      persistent: true,
      action: stuck
        ? undefined
        : {
            label: m.recovery_continue(),
            onClick: () => decide('continue', state),
          },
      onDismiss: () => decide('dismiss', state),
    })
    return () => toastStore.dismiss(id)
  })
</script>
