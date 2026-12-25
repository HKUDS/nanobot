<script lang="ts">
  import Boxes from '@lucide/svelte/icons/boxes'

  import { startConnect } from '#lib/api/channels.js'
  import Entry from '#lib/components/settings/entry.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Switch from '#lib/components/ui/switch.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type {
    NanobotChannelInstanceInfo,
    NanobotFeatureInfo,
  } from '#lib/types/channels.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { channelState } from '#lib/utils/channel-state.js'

  interface Props {
    channel: NanobotFeatureInfo
    /**
     * The one whose settings are shown.
     */
    chosen?: string
    onChoose: (id: string) => void
    onConnect: (extra: Record<string, unknown>) => void
  }

  let { channel, chosen, onChoose, onConnect }: Props = $props()

  const host = getHost()
  const instances = $derived(channel.instances ?? [])
  let doomed = $state.raw<NanobotChannelInstanceInfo>()

  function nameOf({ display_name, name }: NanobotChannelInstanceInfo) {
    return display_name || name
  }

  function remove() {
    const id = doomed?.id
    void attempt(async () => {
      await startConnect(host().gateway, channel.name, {
        operation: 'remove',
        instance_id: id,
      })
      await host().channels.features.load()
    })
  }
</script>

<Section title={m.channel_instances()} icon={Boxes}>
  {#snippet tools()}
    <Button onclick={() => onConnect({ mode: 'add' })}>
      {m.channel_instance_add()}
    </Button>
  {/snippet}
  {#each instances as instance (instance.id)}
    <Entry
      title={nameOf(instance)}
      detail={channelState(instance)}
      quiet={instance.id !== chosen}
      items={[
        {
          id: 'again',
          label: m.channel_reconnect(),
          onSelect: () =>
            onConnect({ mode: 'replace', instance_id: instance.id }),
        },
        {
          id: 'remove',
          label: m.channel_remove(),
          tone: 'danger',
          onSelect: () => {
            doomed = instance
          },
        },
      ]}
      onOpen={() => onChoose(instance.id)}
    >
      {#snippet tail()}
        {#if instance.configured}
          <Switch
            checked={instance.enabled}
            aria-label={nameOf(instance)}
            onCheckedChange={(on) =>
              void attempt(() =>
                host().channels.turn(channel.name, on, instance.id),
              )
            }
          />
        {/if}
      {/snippet}
    </Entry>
  {/each}
</Section>

<AlertDialog
  open={doomed !== undefined}
  title={m.channel_remove_title({ name: doomed ? nameOf(doomed) : '' })}
  description={m.channel_remove_text()}
  confirmLabel={m.channel_remove()}
  tone="danger"
  onConfirm={remove}
  onOpenChange={(open) => {
    if (!open) doomed = undefined
  }}
/>
