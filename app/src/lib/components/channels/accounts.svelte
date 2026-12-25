<script lang="ts">
  import UserRound from '@lucide/svelte/icons/user-round'

  import { startConnect } from '#lib/api/channels.js'
  import Field from '#lib/components/settings/field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type {
    ChannelAccount,
    ChannelAccounts,
  } from '#lib/types/channels.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { soft } from '#lib/utils/motion.js'

  import Members from './members.svelte'

  interface Props {
    channel: string
    onConnect: () => void
  }

  let { channel, onConnect }: Props = $props()

  const host = getHost()
  let version = $state(0)
  /**
   * Read anew whenever something was connected.
   */
  const accounts = $derived.by(() => {
    void host().channels.features.current
    void version
    return startConnect<ChannelAccounts>(host().gateway, channel, {
      operation: 'inspect',
    })
  })

  function disconnect({ organization_id }: ChannelAccount) {
    void attempt(async () => {
      await startConnect(host().gateway, channel, {
        operation: 'disconnect',
        organization_id,
      })
      version += 1
    })
  }
</script>

{#snippet address(label: string, value: string)}
  <Field {label}>
    <span class="ui-fact address" title={value}>{value}</span>
    <CopyButton text={value} />
  </Field>
{/snippet}

{#await accounts then { installations, webhook_url, redirect_uri }}
  <Section title={m.channel_accounts()} icon={UserRound}>
    {#snippet tools()}
      <Button onclick={onConnect}>{m.channel_connect()}</Button>
    {/snippet}
    {#each installations as account (account.organization_id)}
      <div class="account" transition:soft>
        <p>
          {account.organization_name}
          {#if account.authorization_status === 'missing_scopes'}
            <span class="renew">{m.channel_account_renew()}</span>
          {/if}
        </p>
        <AlertDialog
          title={m.channel_remove_title({
            name: account.organization_name,
          })}
          description={m.channel_remove_text()}
          confirmLabel={m.channel_remove()}
          tone="danger"
          onConfirm={() => disconnect(account)}
        >
          {#snippet trigger(props)}
            <Button {...props} variant="ghost">
              {m.channel_remove()}
            </Button>
          {/snippet}
        </AlertDialog>
      </div>
      <Members {channel} account={account.organization_id} />
    {:else}
      <p class="none">{m.channel_accounts_none()}</p>
    {/each}
    {#if redirect_uri}
      {@render address(m.channel_callback(), redirect_uri)}
    {/if}
    {#if webhook_url}
      {@render address(m.channel_webhook(), webhook_url)}
    {/if}
  </Section>
{:catch}
  <!-- Not set up far enough to be asked yet. -->
{/await}

<style>
  .account {
    display: flex;
    gap: 1rem;
    align-items: center;
    justify-content: space-between;
    min-height: 2.75rem;

    & p {
      font-weight: 500;
    }
  }

  .renew {
    margin-inline-start: 0.5rem;
    font-size: var(--text-sm);
    font-weight: 400;
    color: var(--warning);
  }

  .none {
    font-size: var(--text-sm);
    color: var(--ink-3);
  }

  .address {
    max-width: 20rem;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
