<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'

  import { findSkills } from '#lib/api/tools.js'
  import Directory from '#lib/components/tools/directory.svelte'
  import MarketDetail from '#lib/components/tools/market-detail.svelte'
  import SkillDetail from '#lib/components/tools/skill-detail.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { getToolSearch } from '#lib/state/tool-search.svelte.js'
  import type { DirectoryItem } from '#lib/types/directory.js'
  import type {
    MarketplaceSkillSummary,
    SkillSummary,
  } from '#lib/types/skills.js'
  import { matches } from '#lib/utils/tool-state.js'

  const PAUSE = 300
  const MARKETS: Record<MarketplaceSkillSummary['provider'], string> = {
    skills_sh: 'skills.sh',
    skillhub: 'SkillHub',
  }
  const host = getHost()
  const search = getToolSearch()
  const shelf = $derived(host().catalog.skills)
  const skills = $derived(shelf.current ?? [])

  let market = $state.raw<readonly MarketplaceSkillSummary[]>([])
  let status = $state<string>()

  /**
   * Looks elsewhere once the typing rests. The markets may take a while.
   */
  $effect(() => {
    const text = search.text.trim()
    const { http } = host().gateway
    let current = true

    async function look() {
      status = m.skills_looking()
      const found = await findSkills(http, text).catch(() => undefined)
      if (!current) return
      market = found?.skills ?? []
      status = found ? undefined : m.skills_offline()
    }

    const timer = setTimeout(() => void look(), text ? PAUSE : 0)
    return () => {
      current = false
      clearTimeout(timer)
    }
  })

  function itemOf(skill: SkillSummary): DirectoryItem {
    const states = [
      !skill.available && m.tools_state_missing(),
      skill.enabled === false && m.tools_state_off(),
    ]
    return {
      id: skill.name,
      name: skill.name,
      detail: skill.description,
      state: states.find((state) => state !== false),
    }
  }

  function offerOf(skill: MarketplaceSkillSummary): DirectoryItem {
    return {
      id: `market:${skill.id}`,
      name: skill.name,
      detail: skill.source,
      state: skill.installed ? m.tools_state_installed() : undefined,
    }
  }

  const found = $derived(
    skills.filter((skill) =>
      matches(search.text, skill.name, skill.description),
    ),
  )
  const groups = $derived([
    {
      id: 'yours',
      title: m.skills_yours(),
      items: found.filter(({ source }) => source !== 'builtin').map(itemOf),
    },
    {
      id: 'builtin',
      title: m.skills_builtin(),
      items: found.filter(({ source }) => source === 'builtin').map(itemOf),
    },
    ...Object.entries(MARKETS).map(([id, name]) => ({
      id,
      title: m.skills_market({ name }),
      items: market.filter(({ provider }) => provider === id).map(offerOf),
    })),
  ])

  function open(name: string) {
    void goto(
      `${resolve('/(app)/tools/skills')}?item=${encodeURIComponent(name)}`,
      { replace: true },
    )
  }
</script>

<Directory
  note={m.tools_skills_note()}
  {groups}
  loading={!shelf.current}
  {status}
  nameOf={(id) =>
    skills.find(({ name }) => name === id)?.name ??
    market.find((item) => `market:${item.id}` === id)?.name
  }
>
  {#snippet detail(id)}
    {const skill = $derived(skills.find(({ name }) => name === id))}
    {const other = $derived(
      market.find((item) => `market:${item.id}` === id),
    )}
    {#if skill}
      <SkillDetail {skill} />
    {:else if other}
      <MarketDetail skill={other} onInstalled={open} />
    {/if}
  {/snippet}
</Directory>
