<script lang="ts">
  import { changeServer } from '#lib/api/tools.js'
  import Field from '#lib/components/settings/field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { McpPresetInfo } from '#lib/types/mcp.js'
  import { serverState } from '#lib/utils/tool-state.js'

  import DetailHead from './detail-head.svelte'

  interface Props {
    /**
     * A bundle of skills and connections, which is on or off as a whole.
     */
    plugin: McpPresetInfo
  }

  let { plugin }: Props = $props()

  const host = getHost()
  const facts = $derived(
    [
      { label: m.about_version(), text: plugin.version },
      {
        label: m.tools_plugin_may(),
        text: plugin.permissions?.join(', '),
      },
      {
        label: m.tools_plugin_servers(),
        text: plugin.plugin_servers?.join(', '),
      },
      { label: m.tools_plugin_by(), text: plugin.managed_by_cli },
    ].filter(({ text }) => text),
  )

  async function turn(on: boolean) {
    host().takeServers(
      await changeServer(host().gateway, on ? 'enable' : 'disable', {
        name: plugin.name,
      }),
    )
  }
</script>

<DetailHead
  name={plugin.display_name}
  logo={plugin.logo_url}
  state={serverState(plugin)}
  problem={plugin.error}
  description={plugin.description}
  site={plugin.docs_url}
/>

<div class="parts">
  <Section>
    <SwitchField
      label={m.tools_plugin_use()}
      value={plugin.enabled === true}
      onSave={turn}
    />
    {#each facts as { label, text } (label)}
      <Field {label}><span class="fact">{text}</span></Field>
    {/each}
  </Section>
  {#if plugin.plugin_skills?.length}
    <Section title={m.tools_plugin_skills()}>
      {#each plugin.plugin_skills as skill (skill.name)}
        <div class="skill">
          <span>{skill.name}</span>
          <p>{skill.description}</p>
        </div>
      {/each}
    </Section>
  {/if}
</div>

<style>
  .parts {
    margin-block-start: 1.25rem;
  }

  .fact {
    max-width: 20rem;
    font-size: var(--text-sm);
    overflow-wrap: anywhere;
    text-align: end;
    color: var(--ink-2);
  }

  .skill {
    padding-block: 0.375rem;

    & > p {
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      color: var(--ink-3);
    }
  }
</style>
