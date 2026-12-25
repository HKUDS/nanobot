<script lang="ts">
  import Field from '#lib/components/settings/field.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import ToggleGroup from '#lib/components/ui/toggle-group.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Hosts } from '#lib/state/hosts.svelte.js'
  import type { SavedHost } from '#lib/types/hosts.js'

  import PairSteps from './pair-steps.svelte'
  import RouteField from './route-field.svelte'
  import SshSteps from './ssh-steps.svelte'

  interface Props {
    hosts: Hosts
    open: boolean
    /**
     * The one to change, instead of adding another.
     */
    host?: SavedHost
    returned?: string
    onClose: () => void
  }

  let { hosts, open, host, returned, onClose }: Props = $props()

  let way = $state('pair')
</script>

<Dialog
  {open}
  title={host ? m.host_edit() : m.host_add()}
  description={host ? m.host_edit_text() : m.host_add_text()}
  size="lg"
  onOpenChange={(next) => {
    if (!next) onClose()
  }}
>
  {#if host?.paired}
    <RouteField {hosts} {host} />
  {:else if host}
    <SshSteps {hosts} {host} onDone={onClose} />
  {:else}
    {#if !returned}
      <Field label={m.host_way()}>
        <ToggleGroup
          bind:value={way}
          options={[
            { value: 'pair', label: m.host_way_pair() },
            { value: 'ssh', label: m.host_pair_ssh() },
          ]}
          aria-label={m.host_way()}
        />
      </Field>
    {/if}
    {#if way === 'pair'}
      <PairSteps {hosts} {returned} onDone={onClose} />
    {:else}
      <SshSteps {hosts} onDone={onClose} />
    {/if}
  {/if}
</Dialog>
