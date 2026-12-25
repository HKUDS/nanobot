<script lang="ts">
  import { changeApp } from '#lib/api/tools.js'
  import Field from '#lib/components/settings/field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import type { CliAppInfo } from '#lib/types/apps.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { appState } from '#lib/utils/tool-state.js'

  import DetailHead from './detail-head.svelte'
  import RemoveButton from './remove-button.svelte'

  interface Props {
    app: CliAppInfo
  }

  let { app }: Props = $props()

  type Action = Parameters<typeof changeApp>[1]

  const host = getHost()
  let busy = $state<Action>()

  async function run(action: Action) {
    busy = action
    await attempt(async () => {
      const payload = await changeApp(host().gateway, action, app.name)
      host().takeApps(payload)
      if (action !== 'test') return
      toastStore.push({
        title: payload.last_action?.message ?? m.channel_check_ok(),
      })
    })
    busy = undefined
  }
</script>

<DetailHead
  name={app.display_name}
  logo={app.logo_url}
  state={appState(app)}
  description={app.description}
  site={app.manifest?.docs_url}
>
  {#snippet actions()}
    {#if !app.installed}
      <Button
        variant="primary"
        disabled={busy !== undefined || !app.install_supported}
        onclick={() => void run('install')}
      >
        {busy ? m.tools_installing() : m.tools_install()}
      </Button>
    {/if}
  {/snippet}
</DetailHead>

<div class="parts">
  <Section>
    {#if app.requires}
      <Field label={m.tools_needs()}>
        <span class="fact">{app.requires}</span>
      </Field>
    {/if}
    <Field label={m.tools_own_command()}>
      <span class="ui-fact">{app.entry_point}</span>
    </Field>
    {#if app.installed}
      <div class="acts">
        <Button
          disabled={busy !== undefined}
          onclick={() => void run('test')}
        >
          {m.tools_test()}
        </Button>
        <Button
          disabled={busy !== undefined}
          onclick={() => void run('update')}
        >
          {busy === 'update' ? m.tools_working() : m.tools_update()}
        </Button>
        <RemoveButton
          name={app.display_name}
          disabled={busy !== undefined}
          onRemove={() => void run('uninstall')}
        />
      </div>
    {/if}
  </Section>
</div>

<style>
  .parts {
    margin-block-start: 1.25rem;
  }

  .fact {
    font-size: var(--text-sm);
    text-align: end;
    color: var(--ink-2);
  }

  .acts {
    display: flex;
    gap: 0.5rem;
    padding-block: 0.75rem;
  }
</style>
