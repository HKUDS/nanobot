<script lang="ts">
  import ExternalLink from '@lucide/svelte/icons/external-link'
  import { untrack } from 'svelte'

  import {
    cancelConnect,
    pollConnect,
    startConnect,
  } from '#lib/api/channels.js'
  import Button from '#lib/components/ui/button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import Qr from '#lib/components/ui/qr.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { ChannelText } from '#lib/types/channel-pack.js'
  import type { ChannelConnectPayload } from '#lib/types/channels.js'
  import { sayCheck } from '#lib/utils/channel-check.js'
  import { messageOf } from '#lib/utils/guard.js'

  interface Props {
    open: boolean
    channel: string
    label: string
    way: 'code' | 'page'
    text: ChannelText
    /**
     * Which of several is connected, and whether an old link gives way.
     */
    extra?: Record<string, unknown>
    onClose: () => void
  }

  let {
    open,
    channel,
    label,
    way,
    text,
    extra = {},
    onClose,
  }: Props = $props()

  const host = getHost()
  let session = $state.raw<ChannelConnectPayload>()
  let problem = $state<string>()
  let number = $state('')
  let starting = $state(false)

  const waiting = $derived(session?.status === 'pending')
  /**
   * Whether to ask again. A number that is wanted is an answer of its own.
   */
  const asking = $derived(
    open && waiting && problem === undefined && !session?.challenge,
  )
  const address = $derived(session?.authorization_url ?? session?.qr_url)

  async function take(next: Promise<ChannelConnectPayload>) {
    try {
      const news = await next
      if (!open) return
      session = { ...session, ...news }
      settle(news)
    } catch (error) {
      problem = messageOf(error)
    }
  }

  function settle({ status, message }: ChannelConnectPayload) {
    if (status === 'succeeded') {
      void finish()
    } else if (status !== 'pending') {
      problem = sayCheck(text, message) || m.channel_failed()
    }
  }

  async function finish() {
    await host().channels.features.load()
    onClose()
  }

  async function start() {
    starting = true
    session = undefined
    problem = undefined
    await take(startConnect(host().gateway, channel, extra))
    starting = false
  }

  function poll(given: Record<string, unknown> = {}) {
    if (!session) return
    void take(
      pollConnect(host().gateway, channel, session.session_id, given),
    )
  }

  function confirm() {
    poll({ verify_code: number.trim() })
    number = ''
  }

  function leave() {
    if (waiting && session) {
      void cancelConnect(host().gateway, channel, session.session_id).catch(
        () => undefined,
      )
    }
    session = undefined
    onClose()
  }

  $effect(() => {
    if (!asking) return undefined
    const timer = setTimeout(() => poll(), session?.interval_ms ?? 2000)
    return () => clearTimeout(timer)
  })
</script>

<Dialog
  {open}
  title={
    way === 'code'
      ? (text.custom?.scanTitle ?? m.channel_scan({ name: label }))
      : m.channel_page({ name: label })
  }
  description={
    text.custom?.scanDescription ?? text.custom?.scanAgainWarning
  }
  size="sm"
  onOpenChange={(next) => {
    if (!next) leave()
  }}
>
  <div class="connect" {@attach () => untrack(() => void start())}>
    {#if problem}
      <p class="problem" role="alert">{problem}</p>
      <Button variant="primary" onclick={() => void start()}>
        {m.channel_again()}
      </Button>
    {:else if session?.challenge}
      <p>
        {session.verification_failed
          ? m.channel_number_wrong()
          : m.channel_number()}
      </p>
      <Input
        bind:value={number}
        aria-label={m.channel_number()}
        onkeydown={(event) => {
          if (event.key === 'Enter') confirm()
        }}
      />
      <Button variant="primary" disabled={!number.trim()} onclick={confirm}>
        {m.provider_sign_done()}
      </Button>
    {:else}
      {#if way === 'code'}
        <div class="code" aria-busy={!session?.qr_url}>
          {#if session?.qr_url}
            <div class="ui-enter">
              <Qr text={session.qr_url} label={m.channel_code_label()} />
            </div>
          {/if}
        </div>
      {:else if address}
        <Button
          variant="primary"
          onclick={() => window.open(address, '_blank', 'noopener')}
        >
          {m.channel_page({ name: label })}
          <ExternalLink size={14} aria-hidden="true" />
        </Button>
      {/if}
      <p class="state" role="status">
        {starting ? m.channel_installing() : m.channel_waiting()}
      </p>
    {/if}
  </div>
</Dialog>

<style>
  @layer components {
    .connect {
      display: grid;
      gap: 0.75rem;
      justify-items: center;
      padding-block-end: 0.5rem;
      text-align: center;
    }

    .code {
      width: 13.5rem;
      aspect-ratio: 1;
      border-radius: var(--radius-md);
      background: var(--well);
    }

    p {
      font-size: var(--text-sm);
      color: var(--ink-2);
    }

    .state {
      color: var(--ink-3);
    }

    .problem {
      color: var(--danger);
    }
  }
</style>
