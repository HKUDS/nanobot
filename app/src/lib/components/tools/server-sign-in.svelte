<script lang="ts">
  import ExternalLink from '@lucide/svelte/icons/external-link'

  import {
    cancelServerSignIn,
    fetchServerSignIn,
    finishServerSignIn,
  } from '#lib/api/tools.js'
  import Button from '#lib/components/ui/button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Input from '#lib/components/ui/input.svelte'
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
  let answer = $state('')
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

  function close() {
    answer = ''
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

<Dialog
  open={flow !== undefined}
  title={m.provider_sign_title({ name })}
  onOpenChange={(open) => {
    if (!open) leave()
  }}
>
  <div class="steps">
    {#if news?.authorization_url}
      <Button
        variant="primary"
        onclick={() =>
          window.open(news?.authorization_url, '_blank', 'noopener')
        }
      >
        {m.provider_sign_open()}
        <ExternalLink size={14} aria-hidden="true" />
      </Button>
    {/if}
    {#if news?.completion_input === 'callback_url'}
      <p>{m.provider_sign_paste_url()}</p>
      <Input bind:value={answer} aria-label={m.provider_sign_paste_url()} />
    {/if}
    <p class="state" role="status" data-problem={problem ? '' : undefined}>
      {problem ?? m.provider_sign_waiting()}
    </p>
  </div>

  {#snippet footer()}
    <Button variant="ghost" onclick={leave}>{m.ui_cancel()}</Button>
    {#if news?.completion_input === 'callback_url'}
      <Button
        variant="primary"
        disabled={!answer.trim()}
        onclick={() => {
          if (!flow) return
          problem = undefined
          void take(
            finishServerSignIn(host().gateway, flow.flow_id, answer.trim()),
          )
        }}
      >
        {m.provider_sign_done()}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  @layer components {
    .steps {
      display: grid;
      gap: 0.75rem;
      justify-items: start;
    }

    .state {
      font-size: var(--text-sm);
      color: var(--ink-3);

      &[data-problem] {
        color: var(--danger);
      }
    }
  }
</style>
