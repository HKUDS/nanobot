<script lang="ts">
  import Bot from '@lucide/svelte/icons/bot'
  import Server from '@lucide/svelte/icons/server'
  import SquareTerminal from '@lucide/svelte/icons/square-terminal'

  import ChoiceField from '#lib/components/settings/choice-field.svelte'
  import Field from '#lib/components/settings/field.svelte'
  import ImportDialog from '#lib/components/settings/import-dialog.svelte'
  import RuntimeField from '#lib/components/settings/runtime-field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'

  const host = getHost()
  let importing = $state(false)
  const settings = $derived(host().settings)
  const zoned = $derived(
    settings?.runtime_config?.['agents.defaults.timezone_mode'] ===
      'manual',
  )
  const zones = Intl.supportedValuesOf('timeZone').map((value) => ({
    value,
    label: value.replaceAll('_', ' '),
  }))

  async function stop() {
    if (await attempt(() => host().gateway.mutate('gateway.stop'))) {
      toastStore.push({ title: m.runtime_stopping(), tone: 'success' })
    }
  }

  /**
   * Choosing a zone by hand also stops following the computer.
   */
  function setZone(zone: string) {
    return host().change('runtime_config.update', {
      values:
        zone === 'auto'
          ? { 'agents.defaults.timezone_mode': 'auto' }
          : {
              'agents.defaults.timezone_mode': 'manual',
              'agents.defaults.timezone': zone,
            },
    })
  }
</script>

{#snippet path(value: string)}
  <span class="ui-fact path" title={value}>{value}</span>
  <CopyButton text={value} />
{/snippet}

{#if settings}
  <Section title={m.runtime_agent()} icon={Bot}>
    <RuntimeField
      path="agents.defaults.max_tool_iterations"
      label={m.runtime_iterations()}
      hint={m.runtime_iterations_hint()}
    />
    <RuntimeField
      path="agents.defaults.max_concurrent_subagents"
      label={m.runtime_subagents()}
    />
    <RuntimeField
      path="agents.defaults.provider_retry_mode"
      label={m.runtime_retry()}
      options={[
        { value: 'standard', label: m.runtime_retry_standard() },
        { value: 'persistent', label: m.runtime_retry_persistent() },
      ]}
    />
    <RuntimeField
      path="agents.defaults.session_ttl_minutes"
      label={m.runtime_ttl()}
      hint={m.runtime_ttl_hint()}
      unit={m.field_minutes()}
    />
    <RuntimeField
      path="agents.defaults.dream.enabled"
      label={m.runtime_dream()}
      hint={m.runtime_dream_hint({
        schedule: settings.runtime.dream.schedule,
      })}
    />
    <ChoiceField
      label={m.runtime_timezone()}
      look="search"
      value={zoned ? settings.agent.timezone : 'auto'}
      options={[
        {
          value: 'auto',
          label: m.runtime_timezone_auto(),
          description: settings.agent.timezone,
        },
        ...zones,
      ]}
      onSave={setZone}
    />
    <RuntimeField
      path="agents.defaults.max_tool_result_chars"
      label={m.runtime_result()}
      unit={m.runtime_characters()}
    />
    <RuntimeField
      path="agents.defaults.tool_hint_max_length"
      label={m.runtime_hint_length()}
      unit={m.runtime_characters()}
    />
    <RuntimeField
      path="agents.defaults.langfuse_enabled"
      label={m.runtime_langfuse()}
      hint={
        settings.observability?.configured
          ? settings.observability.base_url
          : m.runtime_langfuse_off()
      }
      disabled={!settings.observability?.configured}
    />
  </Section>

  <Section title={m.runtime_gateway()} icon={Server}>
    <RuntimeField path="gateway.host" label={m.runtime_host()} />
    <RuntimeField path="gateway.port" label={m.runtime_port()} />
    <RuntimeField
      path="network.proxy"
      label={m.runtime_proxy()}
      hint={m.runtime_proxy_hint()}
      placeholder="http://127.0.0.1:7890"
    />
    <RuntimeField
      path="gateway.restart_mode"
      label={m.runtime_restart_mode()}
      options={[
        { value: 'auto', label: m.runtime_restart_auto() },
        { value: 'spawn', label: m.runtime_restart_spawn() },
        { value: 'exec', label: m.runtime_restart_exec() },
        { value: 'exit', label: m.runtime_restart_exit() },
      ]}
    />
    <Field label={m.runtime_config()}>
      {@render path(settings.runtime.config_path)}
    </Field>
    <Field label={m.runtime_workspace()}>
      {@render path(settings.runtime.workspace_path)}
    </Field>
    <div class="acts">
      <AlertDialog
        title={m.restart_confirm_title()}
        description={m.restart_confirm()}
        confirmLabel={m.restart_now()}
        onConfirm={() =>
          void attempt(() => host().restart(), m.restart_failed())
        }
      >
        {#snippet trigger(props)}
          <Button {...props} disabled={host().restarting}>
            {m.restart_now()}
          </Button>
        {/snippet}
      </AlertDialog>
      {#if host().capabilities.has('webui.gateway-stop.v1')}
        <AlertDialog
          title={m.runtime_stop_title()}
          description={m.runtime_stop_text()}
          confirmLabel={m.runtime_stop()}
          tone="danger"
          onConfirm={() => void stop()}
        >
          {#snippet trigger(props)}
            <Button {...props} variant="ghost">{m.runtime_stop()}</Button>
          {/snippet}
        </AlertDialog>
      {/if}
    </div>
  </Section>

  {#if host().capabilities.has('webui.profile-import.v1')}
    <Section>
      <Field label={m.import_title()} hint={m.import_summary()}>
        <Button
          onclick={() => {
            importing = true
          }}
        >
          {m.import_choose()}
        </Button>
      </Field>
    </Section>
  {/if}

  <Section title={m.runtime_cli()} icon={SquareTerminal}>
    <RuntimeField
      path="tools.cli_apps.install_timeout"
      label={m.runtime_cli_install()}
      unit={m.field_seconds()}
    />
    <RuntimeField
      path="tools.cli_apps.run_timeout"
      label={m.runtime_cli_run()}
      unit={m.field_seconds()}
    />
    <RuntimeField
      path="tools.cli_apps.catalog_ttl_seconds"
      label={m.runtime_cli_catalog()}
      unit={m.field_seconds()}
    />
  </Section>
{/if}

{#if importing}
  <ImportDialog
    onClose={() => {
      importing = false
    }}
  />
{/if}

<style>
  .path {
    max-width: 18rem;
    overflow: hidden;
    text-overflow: ellipsis;
    direction: rtl;
  }

  .acts {
    display: flex;
    gap: 0.5rem;
    padding-block: 0.75rem;
  }
</style>
