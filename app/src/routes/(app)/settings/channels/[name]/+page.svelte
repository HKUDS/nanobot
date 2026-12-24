<script lang="ts">
  import { resolve } from '$app/paths'
  import ArrowLeft from '@lucide/svelte/icons/arrow-left'
  import ExternalLink from '@lucide/svelte/icons/external-link'

  import Accounts from '#lib/components/channels/accounts.svelte'
  import ChannelMark from '#lib/components/channels/channel-mark.svelte'
  import ChannelSettings from '#lib/components/channels/channel-settings.svelte'
  import ConnectDialog from '#lib/components/channels/connect-dialog.svelte'
  import Instances from '#lib/components/channels/instances.svelte'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { ChannelText } from '#lib/types/channel-pack.js'
  import { formOf, guideOf, textOf } from '#lib/utils/channel-pack.js'
  import { channelState } from '#lib/utils/channel-state.js'

  import type { PageProps } from './$types'

  let { params }: PageProps = $props()

  const host = getHost()
  const channels = $derived(host().channels)
  const channel = $derived(channels.find(params.name))
  const form = $derived(formOf(params.name))
  const guide = $derived(guideOf(form))

  let text = $state.raw<ChannelText>()
  let chosen = $state<string>()
  let connecting = $state.raw<Record<string, unknown>>()

  const several = $derived((channel?.instances?.length ?? 0) > 0)
  const instance = $derived(
    channel?.instances?.find(({ id }) => id === chosen) ??
      channel?.instances?.at(0),
  )
  const label = $derived(text?.displayName ?? channel?.display_name ?? '')

  $effect(() => channels.features.want())
  $effect(() => {
    const { name } = params
    void textOf(name).then((found) => {
      if (name === params.name) text = found
    })
  })
</script>

<a class="back" href={resolve('/(app)/settings/channels')}>
  <ArrowLeft size={14} aria-hidden="true" />
  {m.settings_channels()}
</a>

{#if channel && text}
  <header>
    <ChannelMark name={channel.name} {label} size={28} />
    <div>
      <h2>{label}</h2>
      <p data-failed={channel.runtime_status === 'failed' || undefined}>
        {channel.runtime_error || channelState(channel)}
      </p>
    </div>
    {#if form.connect && !several && !form.accounts}
      <Button
        variant={channel.configured ? 'secondary' : 'primary'}
        onclick={() => {
          connecting = { force: String(channel.configured === true) }
        }}
      >
        {channel.configured ? m.channel_reconnect() : m.channel_connect()}
      </Button>
    {/if}
  </header>

  {#if text.setup?.privacyNotice}
    <p class="note">{text.setup.privacyNotice}</p>
  {/if}
  {#if !channel.installed}
    <p class="note">{m.channel_install()}</p>
  {/if}
  <p class="links">
    {#if guide}
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
      <a href={guide} target="_blank" rel="noreferrer">
        {m.channel_guide()}
        <ExternalLink size={12} aria-hidden="true" />
      </a>
    {/if}
    {#if channel.setup?.official_url}
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
      <a href={channel.setup.official_url} target="_blank" rel="noreferrer">
        {text.setup?.officialLabel ?? m.channel_official({ name: label })}
        <ExternalLink size={12} aria-hidden="true" />
      </a>
    {/if}
  </p>

  {#if channel.configured && !several}
    <SwitchField
      label={m.channel_use()}
      value={channel.enabled}
      onSave={(on) => channels.turn(channel.name, on)}
    />
  {/if}

  {#if form.accounts && channel.configured}
    <Accounts
      channel={channel.name}
      onConnect={() => {
        connecting = { force: 'true' }
      }}
    />
  {/if}
  {#if several}
    <Instances
      {channel}
      chosen={instance?.id}
      onChoose={(id) => {
        chosen = id
      }}
      onConnect={(extra) => {
        connecting = extra
      }}
    />
  {/if}

  <div class="settings">
    {#key instance?.id}
      <ChannelSettings {channel} {instance} {text} />
    {/key}
  </div>

  {#if form.connect}
    <ConnectDialog
      open={connecting !== undefined}
      channel={channel.name}
      {label}
      way={form.connect}
      {text}
      extra={connecting}
      onClose={() => {
        connecting = undefined
      }}
    />
  {/if}
{:else if channels.features.current && !channel}
  <p>{m.channel_missing()}</p>
{/if}

<style>
  @layer components {
    .back {
      display: inline-flex;
      gap: 0.25rem;
      align-items: center;
      margin-block-end: 1rem;
      font-size: var(--text-sm);
      text-decoration: none;
      color: var(--ink-3);

      &:hover {
        color: var(--ink);
      }
    }

    header {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 0.875rem;
      align-items: center;
      margin-block-end: 1rem;

      & h2 {
        font-size: 1.25rem;
        font-weight: 650;
        line-height: 1.3;
      }

      & p {
        font-size: var(--text-sm);
        color: var(--ink-3);

        &[data-failed] {
          color: var(--danger);
        }
      }
    }

    .note {
      margin-block-end: 0.5rem;
      font-size: var(--text-sm);
      color: var(--ink-2);
    }

    .links {
      display: flex;
      flex-wrap: wrap;
      gap: 1rem;
      margin-block-end: 1.5rem;
      font-size: var(--text-sm);

      & a {
        display: inline-flex;
        gap: 0.25rem;
        align-items: center;
      }
    }

    .settings {
      margin-block-start: 1.5rem;
    }
  }
</style>
