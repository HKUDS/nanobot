<script lang="ts">
  import { changeServer } from '#lib/api/tools.js'
  import Section from '#lib/components/settings/section.svelte'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import SearchField from '#lib/components/ui/search-field.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { McpPresetInfo } from '#lib/types/mcp.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { matches } from '#lib/utils/tool-state.js'

  interface Props {
    server: McpPresetInfo
  }

  let { server }: Props = $props()

  /**
   * From here on, looking for one by eye takes too long.
   */
  const MANY = 10
  /**
   * Also the ones that are only added to the server later.
   */
  const EVERY = '*'

  const host = getHost()
  let search = $state('')

  const names = $derived(server.tool_names ?? [])
  const said = $derived(server.tool_descriptions ?? {})
  const allowed = $derived.by(() => {
    const { enabled_tools: enabled = [EVERY] } = server
    return new Set(enabled.includes(EVERY) ? names : enabled)
  })
  const found = $derived(
    names.filter((name) => matches(search, name, said[name])),
  )

  async function save(tools: readonly string[]) {
    const all = tools.length === names.length
    host().takeServers(
      await changeServer(host().gateway, 'tools', {
        name: server.name,
        enabled_tools: all ? [EVERY] : tools,
      }),
    )
  }

  function allow(tool: string, on: boolean) {
    return save(
      names.filter((name) => (name === tool ? on : allowed.has(name))),
    )
  }
</script>

<Section title={m.tools_can()} note={m.tools_can_note()}>
  {#snippet tools()}
    <div class="all">
      <span class="ui-fact">{allowed.size}/{names.length}</span>
      <Button
        size="sm"
        onclick={() =>
          void attempt(() => save(allowed.size > 0 ? [] : names))
        }
      >
        {allowed.size > 0 ? m.tools_all_off() : m.tools_all_on()}
      </Button>
    </div>
  {/snippet}
  {#if names.length > MANY}
    <div class="find">
      <SearchField bind:value={search} label={m.tools_find()} />
    </div>
  {/if}
  {#each found as tool (tool)}
    <SwitchField
      label={tool}
      hint={said[tool]}
      value={allowed.has(tool)}
      onSave={(on) => allow(tool, on)}
    />
  {:else}
    <p class="none">{m.tools_nothing()}</p>
  {/each}
</Section>

<style>
  .all {
    display: flex;
    gap: 0.625rem;
    align-items: center;
    white-space: nowrap;
  }

  .find {
    margin-block: 0.25rem 0.5rem;
  }

  .none {
    color: var(--ink-3);
  }
</style>
