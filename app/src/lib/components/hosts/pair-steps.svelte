<script lang="ts">
  import Field from '#lib/components/settings/field.svelte'
  import PlainField from '#lib/components/settings/plain-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { seconds } from '#lib/state/clock.svelte.js'
  import type { Hosts } from '#lib/state/hosts.svelte.js'
  import type { PairInvitation, PairPreview } from '#lib/types/hosts.js'
  import { codeOf, hostProblem } from '#lib/utils/host-problem.js'
  import { readCode, returnOrigin } from '#lib/utils/pairing.js'
  import { fullTime } from '#lib/utils/time.js'

  interface Props {
    hosts: Hosts
    /**
     * A code that came back with a link.
     */
    returned?: string
    onDone: () => void
  }

  let { hosts, returned = '', onDone }: Props = $props()

  let invitation = $state.raw<PairInvitation>()
  // svelte-ignore state_referenced_locally
  let code = $state(returned)
  let preview = $state.raw<PairPreview>()
  let problem = $state('')
  let busy = $state(false)

  const expired = $derived(
    invitation !== undefined && seconds.now > invitation.expires * 1000,
  )

  async function work(action: () => Promise<void>) {
    busy = true
    problem = ''
    try {
      await action()
    } catch (error) {
      problem = hostProblem(codeOf(error))
    }
    busy = false
  }

  function invite() {
    return work(async () => {
      if (invitation) await hosts.api.uninvite(invitation.id)
      invitation = await hosts.api.invite(returnOrigin())
    })
  }

  function review() {
    const answer = readCode(code)
    return work(async () => {
      if (!answer) throw new Error('pair_invalid')
      preview = await hosts.api.preview(answer.id, answer.code)
    })
  }

  function accept() {
    return work(async () => {
      if (!preview) return
      const saved = await hosts.api.pair(preview.id, code.trim())
      hosts.take(saved)
      onDone()
      void hosts.go(saved.id, preview.hostname)
    })
  }

  function begin() {
    return returned ? review() : invite()
  }

  void begin()
</script>

{#if preview}
  <p>{m.host_pair_access()}</p>
  {#if preview.existing_connection}
    <p class="quiet">{m.host_known()}</p>
  {/if}
  <div class="facts">
    <Field label={m.host_address()}>
      <span class="ui-fact">{preview.host}</span>
    </Field>
    <Field label={m.host_pair_authorized({ date: '' })}>
      <span class="ui-fact">
        {fullTime(preview.authorized_until * 1000)}
      </span>
    </Field>
  </div>
  <p class="quiet">{m.host_pair_fingerprint()}</p>
  <p class="command">{preview.fingerprint}</p>
{:else}
  <p>{m.host_pair_intro()}</p>
  {#if invitation}
    <div class="command">
      <code>{invitation.command}</code>
      <CopyButton text={invitation.command} />
    </div>
    <p class="quiet">
      {expired ? m.host_pair_expired() : m.host_pair_run()}
    </p>
  {/if}
  {#if expired}
    <Button onclick={() => void invite()}>{m.host_pair_restart()}</Button>
  {:else}
    <PlainField
      label={m.host_pair_code()}
      hint={m.host_pair_code_hint()}
      placeholder="nbpc1.…"
      bind:value={code}
    />
  {/if}
{/if}
{#if problem}<p class="problem" role="alert">{problem}</p>{/if}

<div class="acts">
  {#if preview}
    <Button variant="primary" disabled={busy} onclick={() => void accept()}>
      {m.host_connect()}
    </Button>
  {:else}
    <Button
      variant="primary"
      disabled={busy || !code.trim()}
      onclick={() => void review()}
    >
      {m.host_pair_review()}
    </Button>
  {/if}
</div>

<style>
  .quiet {
    margin-block: 0.75rem;
    font-size: var(--text-sm);
    color: var(--ink-3);
  }

  .command {
    display: flex;
    gap: 0.5rem;
    align-items: start;
    max-height: 7rem;
    padding: 0.75rem;
    margin-block-start: 0.75rem;
    border-radius: var(--radius-md);
    overflow-y: auto;
    font-family: var(--font-mono);
    font-size: var(--text-sm);
    overflow-wrap: anywhere;
    background: var(--well);

    & code {
      flex: 1;
      min-width: 0;
    }
  }

  .facts {
    margin-block-start: 0.75rem;
  }

  .problem {
    margin-block-start: 0.75rem;
    font-size: var(--text-sm);
    color: var(--danger);
  }

  .acts {
    display: flex;
    justify-content: end;
    margin-block-start: 1.25rem;
  }
</style>
