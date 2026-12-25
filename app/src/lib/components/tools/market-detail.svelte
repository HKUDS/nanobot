<script lang="ts">
  import { installSkill } from '#lib/api/tools.js'
  import Field from '#lib/components/settings/field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { MarketplaceSkillSummary } from '#lib/types/skills.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { whole } from '#lib/utils/number.js'

  import DetailHead from './detail-head.svelte'

  interface Props {
    skill: MarketplaceSkillSummary
    onInstalled: (name: string) => void
  }

  let { skill, onInstalled }: Props = $props()

  const host = getHost()
  let busy = $state(false)

  const conflict = $derived(skill.installation_status === 'conflict')

  async function install() {
    busy = true
    await attempt(async () => {
      const result = await installSkill(host().gateway, skill)
      host().catalog.skills.current = result.skills
      onInstalled(result.last_action.name)
    })
    busy = false
  }
</script>

<DetailHead
  name={skill.name}
  state={skill.installed ? m.tools_state_installed() : undefined}
  problem={conflict ? m.skills_conflict() : undefined}
  description={m.skills_review()}
  site={skill.url}
>
  {#snippet actions()}
    {#if !skill.installed}
      <Button
        variant="primary"
        disabled={busy || conflict || !skill.install_supported}
        onclick={() => void install()}
      >
        {busy ? m.tools_installing() : m.tools_install()}
      </Button>
    {/if}
  {/snippet}
</DetailHead>

<div class="parts">
  <Section>
    <Field label={m.skills_by()}>
      <span class="ui-fact">{skill.source}</span>
    </Field>
    <Field label={m.skills_installs()}>
      <span class="ui-fact">{whole(skill.installs)}</span>
    </Field>
  </Section>
</div>

<style>
  .parts {
    margin-block-start: 1.25rem;
  }
</style>
