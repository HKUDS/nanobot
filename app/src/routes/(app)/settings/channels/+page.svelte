<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import MessagesSquare from '@lucide/svelte/icons/messages-square'
  import Unplug from '@lucide/svelte/icons/unplug'

  import ChannelMark from '#lib/components/channels/channel-mark.svelte'
  import PairingList from '#lib/components/channels/pairing-list.svelte'
  import Entry from '#lib/components/settings/entry.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { NanobotFeatureInfo } from '#lib/types/channels.js'
  import { channelState, isUsed } from '#lib/utils/channel-state.js'
  import { glide, soft } from '#lib/utils/motion.js'

  const host = getHost()
  const channels = $derived(host().channels)
  const used = $derived(channels.all.filter(isUsed))
  const others = $derived(channels.all.filter((item) => !isUsed(item)))

  $effect(() => channels.load())
</script>

{#snippet row(channel: NanobotFeatureInfo, detail?: string)}
  <Entry
    title={channel.display_name}
    {detail}
    onOpen={() =>
      void goto(
        resolve('/(app)/settings/channels/[name]', { name: channel.name }),
      )
    }
  >
    {#snippet mark()}
      <ChannelMark name={channel.name} label={channel.display_name} />
    {/snippet}
  </Entry>
{/snippet}

<PairingList />
{#if channels.features.current}
  <Section title={m.channels_on()} icon={MessagesSquare}>
    {#each used as channel (channel.name)}
      {@render row(channel, channelState(channel))}
    {:else}
      <p class="none" transition:soft>{m.channels_none()}</p>
    {/each}
  </Section>
  <Section
    title={m.channels_off()}
    icon={Unplug}
    note={m.channels_off_note()}
  >
    <div class="grid" {@attach glide}>
      {#each others as channel (channel.name)}
        {@render row(channel)}
      {/each}
    </div>
  </Section>
{/if}

<style>
  .none {
    font-size: var(--text-sm);
    color: var(--ink-3);
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr));
    column-gap: 2rem;
  }
</style>
