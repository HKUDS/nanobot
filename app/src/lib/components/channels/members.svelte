<script lang="ts">
  import { startConnect } from '#lib/api/channels.js'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import Collapsible from '#lib/components/ui/collapsible.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { ChannelMembers } from '#lib/types/channels.js'

  interface Props {
    channel: string
    account: string
  }

  let { channel, account }: Props = $props()

  const host = getHost()
  let open = $state(false)
  const people = $derived(open ? ask({ operation: 'members' }) : undefined)

  function ask(extra: Record<string, unknown>) {
    return startConnect<ChannelMembers>(host().gateway, channel, {
      ...extra,
      organization_id: account,
    })
  }
</script>

<Collapsible bind:open label={m.channel_members()}>
  {#if people}
    {#await people then { members, legacy_allow_all }}
      {#if legacy_allow_all}
        <p>{m.channel_members_all()}</p>
      {/if}
      {#each members as member (member.id)}
        <SwitchField
          label={member.name}
          hint={member.teams.join(', ')}
          value={member.allowed}
          onSave={(allowed) =>
            ask({
              operation: 'member_access',
              user_id: member.id,
              allowed: String(allowed),
            })
          }
        />
      {/each}
    {:catch error}
      <p role="alert">{error.message}</p>
    {/await}
  {/if}
</Collapsible>

<style>
  p {
    font-size: var(--text-sm);
    color: var(--ink-3);
  }
</style>
