<script lang="ts">
  import KeyRound from '@lucide/svelte/icons/key-round'
  import LogOut from '@lucide/svelte/icons/log-out'
  import MonitorCheck from '@lucide/svelte/icons/monitor-check'
  import Plug from '@lucide/svelte/icons/plug'
  import Plus from '@lucide/svelte/icons/plus'
  import Unplug from '@lucide/svelte/icons/unplug'
  import UserCheck from '@lucide/svelte/icons/user-check'

  import { startSignIn } from '#lib/api/models.js'
  import Section from '#lib/components/settings/section.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import SearchField from '#lib/components/ui/search-field.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { ProviderForm } from '#lib/state/provider-form.svelte.js'
  import type { ProviderOAuthAuthorizationRequired } from '#lib/types/models.js'
  import type { ProviderRow } from '#lib/types/settings.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { glide, soft } from '#lib/utils/motion.js'
  import { hasWords } from '#lib/utils/words.js'

  import ProviderDialog from './provider-dialog.svelte'
  import ProviderMark from './provider-mark.svelte'
  import SignInDialog from './sign-in-dialog.svelte'

  interface Props {
    /**
     * One to be set up right away.
     */
    asked?: string | null
    /**
     * It can be used from now on.
     */
    onConnected: (name: string) => void
  }

  let { asked, onConnected }: Props = $props()

  /**
   * Enough to show what there is. The search finds the others.
   */
  const MOST = 18

  const host = getHost()
  const settings = $derived(host().settings)
  const providers = $derived(settings?.providers ?? [])
  const ready = $derived(providers.filter(({ configured }) => configured))
  const rest = $derived(
    providers.filter((row) => !row.configured && row.name !== 'custom'),
  )

  let search = $state('')
  let all = $state(false)
  const found = $derived(
    rest.filter(({ name, label }) => hasWords(search, [name, label])),
  )
  const cut = $derived(!all && !search && found.length > MOST)
  const wall = $derived(cut ? found.slice(0, MOST) : found)

  const wanted = $derived(providers.find(({ name }) => name === asked))
  let form = $derived(
    wanted && wanted.auth_type !== 'oauth'
      ? new ProviderForm(wanted)
      : undefined,
  )
  let flow = $state.raw<ProviderOAuthAuthorizationRequired>()

  /**
   * The models that come from there.
   */
  function modelsOf({ name }: ProviderRow): string[] {
    return (settings?.model_presets ?? [])
      .filter(
        (preset) =>
          !preset.is_default &&
          (preset.resolved_provider ?? preset.provider) === name,
      )
      .map((preset) => preset.name)
  }

  async function signIn(row: ProviderRow) {
    await attempt(async () => {
      const result = await startSignIn(host().gateway, row.name)
      if ('flow_id' in result) flow = result
      else await host().loadSettings()
    })
  }

  function setUp(row?: ProviderRow) {
    if (row?.auth_type === 'oauth') void signIn(row)
    else form = new ProviderForm(row)
  }

  function signOut(row: ProviderRow) {
    void attempt(() =>
      host().change('provider.oauth_logout', { provider: row.name }),
    )
  }

  function hostOf(row: ProviderRow): string {
    const address = row.api_base ?? row.default_api_base ?? ''
    return URL.canParse(address) ? new URL(address).host : ''
  }

  function finish(saved?: ProviderForm) {
    form = undefined
    if (saved) welcome(saved.row ?? { name: createdName() })
  }

  function createdName(): string {
    return host().settings?.created_provider ?? ''
  }

  /**
   * One that was there before has only been changed.
   */
  function welcome(row: { name: string; configured?: boolean }) {
    if (row.name && !row.configured) onConnected(row.name)
  }
</script>

{#snippet standing(row: ProviderRow)}
  {#if row.auth_type === 'oauth'}
    <UserCheck size={12} aria-hidden="true" />
    {row.oauth_account ?? m.providers_signed()}
  {:else if row.api_key_hint}
    <KeyRound size={12} aria-hidden="true" />
    <span class="ui-fact">{row.api_key_hint}</span>
  {:else}
    <MonitorCheck size={12} aria-hidden="true" />
    {m.providers_ready()}
  {/if}
{/snippet}

<Section title={m.providers_title()} icon={Plug} note={m.providers_note()}>
  {#if ready.length > 0}
    <ul class="tiles" {@attach glide}>
      {#each ready as row (row.name)}
        {const models = $derived(modelsOf(row))}
        <li class="tile" transition:soft>
          <button
            type="button"
            class="face"
            onclick={() => (form = new ProviderForm(row))}
          >
            <ProviderMark name={row.name} label={row.label} size={36} />
            <span class="names">
              <span class="name">{row.label}</span>
              <span class="host">{hostOf(row)}</span>
            </span>
            <span class="standing">{@render standing(row)}</span>
            <span class="uses" data-none={models.length === 0 || undefined}>
              {models.length > 0 ? models.join(', ') : m.providers_unused()}
            </span>
          </button>
          {#if row.auth_type === 'oauth'}
            <div class="out">
              <Button
                variant="ghost"
                size="sm"
                icon
                aria-label={m.provider_sign_out()}
                title={m.provider_sign_out()}
                onclick={() => signOut(row)}
              >
                <LogOut size={14} aria-hidden="true" />
              </Button>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</Section>

<Section title={m.providers_rest()} icon={Unplug}>
  {#snippet tools()}
    <div class="find">
      <SearchField bind:value={search} label={m.providers_find()} />
    </div>
  {/snippet}
  <!-- Everyone else, by their marks. -->
  <ul class="wall" {@attach glide}>
    <li>
      <button type="button" class="brick" onclick={() => setUp()}>
        <span class="plus"><Plus size={14} aria-hidden="true" /></span>
        {m.providers_own()}
      </button>
    </li>
    {#each wall as row (row.name)}
      <li transition:soft>
        <button type="button" class="brick" onclick={() => setUp(row)}>
          <ProviderMark name={row.name} label={row.label} size={24} />
          <span class="label">{row.label}</span>
        </button>
      </li>
    {/each}
    {#if cut}
      <li>
        <button
          type="button"
          class="brick all"
          onclick={() => (all = true)}
        >
          {m.providers_all({ count: found.length })}
        </button>
      </li>
    {/if}
  </ul>
</Section>

<ProviderDialog {form} onClose={finish} />
<SignInDialog
  {flow}
  name={providers.find(({ name }) => name === flow?.provider)?.label ?? ''}
  onClose={() => {
    flow = undefined
  }}
/>

<style>
  @layer components {
    ul {
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .tiles {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr));
      gap: 0.5rem;
      padding-block-start: 0.375rem;
    }

    .tile {
      position: relative;
    }

    .face {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 0.75rem;
      align-items: center;
      width: 100%;
      height: 100%;
      padding: 0.875rem;
      border-radius: var(--radius-xl);
      corner-shape: var(--corner-shape);
      background: var(--well);
      backdrop-filter: var(--frost);
      text-align: start;
      cursor: default;
      transition: background var(--time-tint) linear;

      &:hover {
        background: var(--well-hover);
      }
    }

    .names {
      display: grid;
      min-width: 0;
    }

    .name,
    .host,
    .uses,
    .label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .name {
      font-size: var(--text-md);
      font-weight: 600;
      line-height: var(--line-sm);
    }

    .host {
      min-height: var(--line-xs);
      font-size: var(--text-xs);
      line-height: var(--line-xs);
      color: var(--ink-3);
    }

    .standing,
    .uses {
      grid-column: 1 / -1;
      font-size: var(--text-xs);
      line-height: var(--line-xs);
    }

    .standing {
      display: flex;
      gap: 0.375rem;
      align-items: center;
      min-width: 0;
      overflow: hidden;
      white-space: nowrap;
      color: var(--ink-3);

      & > :global(.lucide) {
        color: var(--success);
      }
    }

    .uses {
      margin-block-start: -0.5rem;
      font-weight: 500;
      color: var(--ink-2);

      &[data-none] {
        font-weight: 400;
        color: var(--ink-3);
      }
    }

    .out {
      position: absolute;
      inset: 0.5rem 0.5rem auto auto;
      opacity: 0;
      transition: opacity var(--time-tint) linear;

      .tile:is(:hover, :focus-within) > & {
        opacity: 1;
      }
    }

    .find {
      width: min(14rem, 45vw);
    }

    .wall {
      display: flex;
      flex-wrap: wrap;
      gap: 0.25rem;
      padding-block-start: 0.375rem;
      margin-inline: -0.25rem;
    }

    .brick {
      display: flex;
      gap: 0.5rem;
      align-items: center;
      height: 2.25rem;
      padding-inline: 0.375rem 0.75rem;
      border-radius: var(--radius-lg);
      font-size: var(--text-sm);
      color: var(--ink-2);
      cursor: default;

      &:hover {
        background: var(--well);
        color: var(--ink);
      }

      &.all {
        padding-inline: 0.75rem;
        color: var(--ink-3);
      }
    }

    .label {
      max-width: 12rem;
    }

    .plus {
      display: grid;
      place-items: center;
      width: 24px;
      height: 24px;
      border: 1.5px dashed var(--faint);
      border-radius: 28%;
    }
  }
</style>
