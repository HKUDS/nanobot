<script lang="ts">
  import ExternalLink from '@lucide/svelte/icons/external-link'

  import { cancelSignIn, finishSignIn } from '#lib/api/models.js'
  import Button from '#lib/components/ui/button.svelte'
  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import { m } from '#lib/paraglide/messages.js'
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

  let answer = $state('')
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
    answer = ''
    problem = undefined
    onClose()
  }

  function giveUp() {
    if (flow) void cancelSignIn(host().gateway, flow).catch(() => undefined)
    finish()
  }

  $effect(() => {
    if (!flow || problem) return undefined
    const timer = setInterval(() => void ask(), EVERY)
    return () => clearInterval(timer)
  })
</script>

<Dialog
  open={flow !== undefined}
  title={m.provider_sign_title({ name })}
  onOpenChange={(open) => {
    if (!open) giveUp()
  }}
>
  {#if flow}
    <ol>
      <li>
        <Button
          variant="primary"
          onclick={() =>
            window.open(flow.authorization_url, '_blank', 'noopener')
          }
        >
          {m.provider_sign_open()}
          <ExternalLink size={14} aria-hidden="true" />
        </Button>
      </li>
      {#if flow.user_code}
        <li>
          <p>{m.provider_sign_code()}</p>
          <div class="code">
            <span>{flow.user_code}</span>
            <CopyButton text={flow.user_code} />
          </div>
        </li>
      {/if}
      {#if flow.completion_input !== 'device_code'}
        <li>
          <p>
            {flow.completion_input === 'callback_url'
              ? m.provider_sign_paste_url()
              : m.provider_sign_paste()}
          </p>
          <Input bind:value={answer} aria-label={m.provider_sign_paste()} />
        </li>
      {/if}
    </ol>
    <p class="state" role="status" data-problem={problem ? '' : undefined}>
      {problem ?? m.provider_sign_waiting()}
    </p>
  {/if}

  {#snippet footer()}
    <Button variant="ghost" onclick={giveUp}>{m.ui_cancel()}</Button>
    {#if flow?.completion_input !== 'device_code'}
      <Button
        variant="primary"
        disabled={!answer.trim()}
        onclick={() => void ask(answer.trim())}
      >
        {m.provider_sign_done()}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  @layer components {
    ol {
      display: grid;
      gap: 1rem;
      list-style: none;
    }

    li {
      display: grid;
      gap: 0.5rem;
      justify-items: start;
    }

    .code {
      display: flex;
      gap: 0.5rem;
      align-items: center;
      font-family: var(--font-mono);
      font-size: 1.375rem;
      letter-spacing: 0.06em;
    }

    .state {
      margin-block-start: 1rem;
      font-size: var(--text-sm);
      color: var(--ink-3);

      &[data-problem] {
        color: var(--danger);
      }
    }
  }
</style>
