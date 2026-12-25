<script lang="ts">
  import FolderLock from '@lucide/svelte/icons/folder-lock'
  import SquareTerminal from '@lucide/svelte/icons/square-terminal'
  import Wrench from '@lucide/svelte/icons/wrench'

  import ChoiceField from '#lib/components/settings/choice-field.svelte'
  import Field from '#lib/components/settings/field.svelte'
  import RuntimeField from '#lib/components/settings/runtime-field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { SandboxCheck } from '#lib/types/settings.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { sandboxReason } from '#lib/utils/sandbox.js'

  const host = getHost()
  const advanced = $derived(host().settings?.advanced)
  const config = $derived(host().settings?.runtime_config ?? {})
  const runs = $derived(config['tools.exec.enable'] === true)
  const boxed = $derived(Boolean(config['tools.exec.sandbox']))

  let checked = $state.raw<SandboxCheck>()
  let checking = $state(false)
  const sandbox = $derived(checked ?? advanced?.exec_sandbox_status)

  const verdicts: Record<SandboxCheck['state'], () => string> = {
    disabled: m.safety_sandbox_off,
    off: m.safety_sandbox_off,
    passed: m.safety_sandbox_passed,
    unavailable: m.safety_sandbox_unavailable,
    unchecked: m.safety_sandbox_unchecked,
    unsupported: m.safety_sandbox_unsupported,
  }

  function setAccess(change: Record<string, unknown>) {
    return host().change('network_safety.update', {
      webui_allow_local_service_access:
        advanced?.webui_allow_local_service_access,
      webui_default_access_mode: advanced?.webui_default_access_mode,
      ...change,
    })
  }

  async function check() {
    checking = true
    await attempt(async () => {
      const result = await host().gateway.mutate<{
        sandbox: SandboxCheck
      }>('settings.sandbox.check')
      checked = result.sandbox
    })
    checking = false
  }
</script>

{#if advanced}
  <Section title={m.safety_access()} icon={FolderLock}>
    <ChoiceField
      label={m.safety_default()}
      look="row"
      value={
        advanced.webui_default_access_mode === 'full' ? 'full' : 'default'
      }
      options={[
        { value: 'default', label: m.place_restricted() },
        { value: 'full', label: m.place_full() },
      ]}
      onSave={(value) => setAccess({ webui_default_access_mode: value })}
    />
    <RuntimeField
      path="tools.restrict_to_workspace"
      label={m.safety_everywhere()}
      hint={m.safety_everywhere_hint()}
    />
    <SwitchField
      label={m.safety_local()}
      value={advanced.webui_allow_local_service_access}
      onSave={(value) =>
        setAccess({ webui_allow_local_service_access: value })
      }
    />
    <RuntimeField
      path="tools.ssrf_whitelist"
      label={m.safety_ssrf()}
      hint={m.safety_ssrf_hint()}
    />
  </Section>

  <Section title={m.safety_commands()} icon={SquareTerminal}>
    <RuntimeField path="tools.exec.enable" label={m.safety_exec()} />
    {#if runs}
      <RuntimeField
        path="tools.exec.timeout"
        label={m.safety_exec_time()}
        unit={m.field_seconds()}
      />
      {#if sandbox?.supported_backend}
        <RuntimeField
          path="tools.exec.sandbox"
          label={m.safety_sandbox()}
          hint={sandboxReason(sandbox.reason) ?? verdicts[sandbox.state]()}
          options={[
            { value: '', label: m.safety_sandbox_off() },
            {
              value: sandbox.supported_backend,
              label: sandbox.supported_backend,
            },
          ]}
        />
      {:else}
        <Field label={m.safety_sandbox()}>
          <span class="state">{m.safety_sandbox_unsupported()}</span>
        </Field>
      {/if}
      {#if boxed}
        <Field label={m.safety_sandbox_check()}>
          <Button disabled={checking} onclick={() => void check()}>
            {m.safety_sandbox_check()}
          </Button>
        </Field>
        <RuntimeField
          path="tools.exec.sandbox_launcher"
          label={m.safety_launcher()}
        />
        <RuntimeField
          path="tools.exec.sandbox_ro_binds"
          label={m.safety_ro()}
        />
        <RuntimeField
          path="tools.exec.sandbox_rw_binds"
          label={m.safety_rw()}
        />
      {/if}
      <RuntimeField
        path="tools.exec.allow_patterns"
        label={m.safety_allow()}
        hint={m.safety_patterns_hint()}
      />
      <RuntimeField
        path="tools.exec.deny_patterns"
        label={m.safety_deny()}
        hint={m.safety_patterns_hint()}
      />
      <RuntimeField
        path="tools.exec.allowed_env_keys"
        label={m.safety_env()}
      />
      <RuntimeField
        path="tools.exec.path_prepend"
        label={m.safety_path_first()}
      />
      <RuntimeField
        path="tools.exec.path_append"
        label={m.safety_path_last()}
      />
    {/if}
  </Section>

  <Section title={m.safety_tools()} icon={Wrench}>
    <RuntimeField path="tools.file.enable" label={m.safety_files()} />
    <RuntimeField path="tools.cli_apps.enable" label={m.safety_apps()} />
    <RuntimeField
      path="tools.max_session_messages_per_minute"
      label={m.safety_messages()}
      unit={m.safety_per_minute()}
    />
    <RuntimeField
      path="tools.webui_allow_remote_package_install"
      label={m.safety_remote_install()}
      hint={m.safety_remote_install_hint()}
    />
  </Section>
{/if}

<style>
  .state {
    font-size: var(--text-sm);
    color: var(--ink-3);
  }
</style>
