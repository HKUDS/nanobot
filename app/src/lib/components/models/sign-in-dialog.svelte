<script lang="ts">
  import { cancelSignIn, finishSignIn } from '#lib/api/models.js'
  import SignInSteps from '#lib/components/settings/sign-in-steps.svelte'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { ProviderOAuthAuthorizationRequired } from '#lib/types/models.js'
  import { messageOf } from '#lib/utils/guard.js'

  interface Props {
    flow: ProviderOAuthAuthorizationRequired | undefined
    name: string
    onClose: () => void
  }

  let { flow, name, onClose }: Props = $props()

  const EVERY = 2000
  const host = getHost()

  let problem = $state<string>()

  /**
   * The page the user is sent to may report back by itself, so this asks.
   */
  async function ask(given?: string) {
    if (!flow) return
    try {
      const result = await finishSignIn(host().gateway, flow, given)
      if ('status' in result && result.status === 'pending') return
      await host().loadSettings()
      finish()
    } catch (error) {
      problem = messageOf(error)
    }
  }

  function finish() {
    problem = undefined
    onClose()
  }

  function giveUp() {
    if (flow) void cancelSignIn(host().gateway, flow).catch(() => undefined)
    finish()
  }

  const ASKS = {
    device_code: undefined,
    callback_url: 'url',
    authorization_code: 'code',
  } as const
  const asks = $derived(
    ASKS[flow?.completion_input ?? 'authorization_code'],
  )

  $effect(() => {
    if (!flow || problem) return undefined
    const timer = setInterval(() => void ask(), EVERY)
    return () => clearInterval(timer)
  })
</script>

<SignInSteps
  open={flow !== undefined}
  {name}
  page={flow?.authorization_url}
  code={flow?.user_code}
  {asks}
  {problem}
  onAnswer={(answer) => void ask(answer)}
  onLeave={giveUp}
/>
