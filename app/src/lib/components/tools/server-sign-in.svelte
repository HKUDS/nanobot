<script lang="ts">
  import {
    cancelServerSignIn,
    fetchServerSignIn,
    finishServerSignIn,
  } from '#lib/api/tools.js'
  import SignInSteps from '#lib/components/settings/sign-in-steps.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { McpOAuthFlowPayload } from '#lib/types/mcp.js'
  import { messageOf } from '#lib/utils/guard.js'

  interface Props {
    flow: McpOAuthFlowPayload | undefined
    name: string
    onClose: () => void
  }

  let { flow, name, onClose }: Props = $props()

  const EVERY = 1500
  const OVER = ['connected', 'failed', 'cancelled']
  const host = getHost()

  let news = $derived(flow)
  let problem = $state<string>()
  const over = $derived(OVER.includes(news?.status ?? ''))

  async function take(next: Promise<McpOAuthFlowPayload>) {
    try {
      news = await next
      if (news.status === 'connected') {
        await finish()
      } else if (news.status === 'failed') {
        problem = news.error ?? m.tools_state_failed()
      }
    } catch (error) {
      problem = messageOf(error)
    }
  }

  async function finish() {
    if (news) host().takeRestart(news)
    await host().catalog.servers.load()
    close()
  }

  function answer(url: string) {
    if (!flow) return
    problem = undefined
    void take(finishServerSignIn(host().gateway, flow.flow_id, url))
  }

  function close() {
    problem = undefined
    onClose()
  }

  function leave() {
    if (flow && !over) {
      void cancelServerSignIn(host().gateway, flow.flow_id).catch(
        () => undefined,
      )
    }
    close()
  }

  $effect(() => {
    if (!flow || over || problem) return undefined
    const { flow_id: id } = flow
    const timer = setInterval(
      () => void take(fetchServerSignIn(host().gateway.http, id)),
      EVERY,
    )
    return () => clearInterval(timer)
  })
</script>

<SignInSteps
  open={flow !== undefined}
  {name}
  page={news?.authorization_url}
  asks={news?.completion_input && 'url'}
  {problem}
  onAnswer={answer}
  onLeave={leave}
/>
