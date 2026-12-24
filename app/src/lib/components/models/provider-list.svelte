<script lang="ts">
  import LogOut from '@lucide/svelte/icons/log-out'
  import Plus from '@lucide/svelte/icons/plus'

  import { startSignIn } from '#lib/api/models.js'
  import Entry from '#lib/components/settings/entry.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Command from '#lib/components/ui/command.svelte'
  import Popover from '#lib/components/ui/popover.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { ProviderForm } from '#lib/state/provider-form.svelte.js'
  import type { ProviderOAuthAuthorizationRequired } from '#lib/types/models.js'
  import type { ProviderRow } from '#lib/types/settings.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { attempt } from '#lib/utils/attempt.js'

  import ProviderDialog from './provider-dialog.svelte'
  import SignInDialog from './sign-in-dialog.svelte'

  interface Props {
    /**
     * One to be set up right away.
     */
    asked?: string | null
  }

  let { asked }: Props = $props()

  const host = getHost()
  const providers = $derived(host().settings?.providers ?? [])
  const ready = $derived(providers.filter(({ configured }) => configured))

  const wanted = $derived(providers.find(({ name }) => name === asked))
  let form = $derived(
    wanted && wanted.auth_type !== 'oauth'
      ? new ProviderForm(wanted)
      : undefined,
  )
  let flow = $state.raw<ProviderOAuthAuthorizationRequired>()
  let adding = $state(false)

  async function signIn(row: ProviderRow) {
    await attempt(async () => {
      const result = await startSignIn(host().gateway, row.name)
      if ('flow_id' in result) flow = result
      else await host().loadSettings()
    })
  }

  function setUp(row?: ProviderRow) {
    adding = false
    if (row?.auth_type === 'oauth') void signIn(row)
    else form = new ProviderForm(row)
  }

  function open(row: ProviderRow) {
    form = new ProviderForm(row)
  }

  function menuOf(row: ProviderRow): MenuEntry[] {
    if (row.auth_type !== 'oauth') return []
    return [
      {
        id: 'out',
        label: m.provider_sign_out(),
        icon: LogOut,
        onSelect: () =>
          void attempt(() =>
            host().change('provider.oauth_logout', { provider: row.name }),
          ),
      },
    ]
  }

  function stateOf(row: ProviderRow): string {
    if (row.auth_type === 'oauth') return m.providers_signed()
    return row.api_key_hint ? m.providers_key() : m.providers_ready()
  }

  const groups = $derived([
    {
      id: 'own',
      items: [
        {
          id: 'own',
          label: m.providers_own(),
          icon: Plus,
          onSelect: () => setUp(),
        },
      ],
    },
    {
      id: 'known',
      items: providers
        .filter((row) => !row.configured && row.name !== 'custom')
        .map((row) => ({
          id: row.name,
          label: row.label,
          onSelect: () => setUp(row),
        })),
    },
  ])
</script>

<Section title={m.providers_title()} note={m.providers_note()}>
  {#snippet tools()}
    <Popover bind:open={adding} align="end" flush>
      {#snippet trigger(props)}
        <Button {...props}>{m.providers_add()}</Button>
      {/snippet}
      <div class="find">
        <Command {groups} placeholder={m.providers_find()} />
      </div>
    </Popover>
  {/snippet}
  {#each ready as row (row.name)}
    <Entry
      title={row.label}
      detail={row.api_base ?? row.default_api_base ?? undefined}
      items={menuOf(row)}
      onOpen={() => open(row)}
    >
      {#snippet tail()}{stateOf(row)}{/snippet}
    </Entry>
  {/each}
</Section>

<ProviderDialog
  {form}
  onClose={() => {
    form = undefined
  }}
/>
<SignInDialog
  {flow}
  name={providers.find(({ name }) => name === flow?.provider)?.label ?? ''}
  onClose={() => {
    flow = undefined
  }}
/>

<style>
  .find {
    width: 20rem;
    max-width: 80vw;
  }
</style>
