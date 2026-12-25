<script lang="ts">
  import { fetchSkillWeeks, installSkill } from '#lib/api/tools.js'
  import Field from '#lib/components/settings/field.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { MarketplaceSkillSummary } from '#lib/types/skills.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { whole } from '#lib/utils/number.js'

  import DetailHead from './detail-head.svelte'
  import Weeks from './weeks.svelte'

  interface Props {
    skill: MarketplaceSkillSummary
    onInstalled: (name: string) => void
  }

  let { skill, onInstalled }: Props = $props()

  const host = getHost()
  let busy = $state(false)

  const conflict = $derived(skill.installation_status === 'conflict')
  const weeks = $derived(fetchSkillWeeks(host().gateway.http, skill))
  const problem = $derived.by(() => {
    if (conflict) return m.skills_conflict()
    if (skill.installation_status === 'unknown') return m.skills_origin()
    return skill.install_supported ? undefined : m.skills_npx()
  })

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
  {problem}
  description={m.skills_review()}
  site={skill.url}
>
  {#snippet actions()}
    {#if !skill.installed}
      <Button
        variant="primary"
        disabled={busy || problem !== undefined}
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
    {#if skill.version}
      <Field label={m.about_version()}>
        <span class="ui-fact">{skill.version}</span>
      </Field>
    {/if}
    <Field
      label={
        skill.metric === 'installs_24h'
          ? m.skills_installs_day()
          : m.skills_installs()
      }
    >
      <span class="ui-fact">{whole(skill.installs)}</span>
    </Field>
    {#await weeks then values}
      {#if values.length > 1}<Weeks {values} />{/if}
    {:catch}
      <!-- It is only a picture of how well known it is. -->
    {/await}
  </Section>
</div>

<style>
  .parts {
    margin-block-start: 1.25rem;
  }
</style>
