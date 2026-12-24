<script lang="ts">
  import Field from '#lib/components/settings/field.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import ToggleGroup from '#lib/components/ui/toggle-group.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Hosts } from '#lib/state/hosts.svelte.js'

  import PairSteps from './pair-steps.svelte'
  import SshSteps from './ssh-steps.svelte'

  interface Props {
    hosts: Hosts
    open: boolean
    returned?: string
    onClose: () => void
  }

  let { hosts, open, returned, onClose }: Props = $props()

  let way = $state('pair')
</script>

<Dialog
  {open}
  title={m.host_add()}
  description={m.host_add_text()}
  size="lg"
  onOpenChange={(next) => {
    if (!next) onClose()
  }}
>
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
</Dialog>
