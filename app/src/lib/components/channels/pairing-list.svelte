<script lang="ts">
  import UsersRound from '@lucide/svelte/icons/users-round'

  import Section from '#lib/components/settings/section.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { seconds } from '#lib/state/clock.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { PairingRequestInfo } from '#lib/types/channels.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { fold, soft } from '#lib/utils/motion.js'
  import { leftShort } from '#lib/utils/time.js'

  const EVERY = 5000
  const host = getHost()
  const channels = $derived(host().channels)
  const requests = $derived(channels.pairing.current?.requests ?? [])

  const isOver = ({ expires_at_ms: end }: PairingRequestInfo) =>
    Boolean(end) && Number(end) <= seconds.now

  function sayLeft(request: PairingRequestInfo): string {
    if (isOver(request)) return m.pairing_expired()
    if (request.delivery_status === 'sending') return m.pairing_sending()
    const { expires_at_ms: end } = request
    return end
      ? m.pairing_expires({ left: leftShort(end, seconds.now) })
      : ''
  }

  /**
   * Someone may be waiting on the other side.
   */
  $effect(() => {
    const { pairing } = channels
    const timer = setInterval(() => void pairing.load(), EVERY)
    return () => clearInterval(timer)
  })
</script>

{#if requests.length > 0}
  <div transition:fold>
    <Section
      title={m.channels_people()}
      icon={UsersRound}
      note={m.channels_people_note()}
    >
      {#each requests as request (request.code)}
        {const { code, channel, sender_id } = $derived(request)}
        <div class="request" transition:soft>
          <span class="code">{code}</span>
          <p>
            <span class="who">{sender_id}</span>
            <span class="from">
              {channels.find(channel)?.display_name ?? channel}
              <span class="left">{sayLeft(request)}</span>
            </span>
            {#if request.delivery_status === 'failed'}
              <span class="unsent">{m.pairing_unsent()}</span>
            {/if}
          </p>
          <Button
            variant="ghost"
            onclick={() => void attempt(() => channels.answer(code, false))}
          >
            {m.channels_deny()}
          </Button>
          <Button
            variant="primary"
            disabled={isOver(request)}
            onclick={() => void attempt(() => channels.answer(code, true))}
          >
            {m.channels_allow()}
          </Button>
        </div>
      {/each}
    </Section>
    <div class="gap"></div>
  </div>
{/if}

<style>
  @layer components {
    .request {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto auto;
      gap: 0.75rem;
      align-items: center;
      min-height: 3rem;
    }

    .code {
      font-family: var(--font-mono);
      font-size: var(--text-lg);
      letter-spacing: 0.04em;
    }

    p {
      display: grid;
      font-size: var(--text-sm);
      line-height: var(--line-sm);
    }

    .who {
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .from {
      color: var(--ink-3);
    }

    .left {
      margin-inline-start: 0.5rem;
      font-variant-numeric: tabular-nums;
    }

    .unsent {
      color: var(--warning);
    }

    .gap {
      height: 2.25rem;
    }
  }
</style>
