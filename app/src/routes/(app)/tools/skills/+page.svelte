<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'

  import { findSkills } from '#lib/api/tools.js'
  import Directory from '#lib/components/tools/directory.svelte'
  import MarketDetail from '#lib/components/tools/market-detail.svelte'
  import SkillDetail from '#lib/components/tools/skill-detail.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { DirectoryItem } from '#lib/types/directory.js'
  import type {
    MarketplaceSkillSummary,
    SkillSummary,
  } from '#lib/types/skills.js'
  import { matches } from '#lib/utils/tool-state.js'

  const PAUSE = 300
  const host = getHost()
  const shelf = $derived(host().catalog.skills)
  const skills = $derived(shelf.current ?? [])

  let search = $state('')
  let market = $state.raw<readonly MarketplaceSkillSummary[]>([])
  let offline = $state(false)

  /**
   * Looks elsewhere once the typing rests.
   */
  $effect(() => {
    const text = search.trim()
    const { http } = host().gateway
    let current = true
    const timer = setTimeout(
      () => {
        findSkills(http, text)
          .then((result) => {
            if (!current) return
            market = result.skills
            offline = false
          })
          .catch(() => {
            offline = current
          })
      },
      text ? PAUSE : 0,
    )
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

  const found = $derived(
    skills.filter((skill) =>
      matches(search, skill.name, skill.description),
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
    {
      id: 'market',
      title: offline ? m.skills_offline() : m.skills_market(),
      items: market.map((skill) => ({
        id: `market:${skill.id}`,
        name: skill.name,
        detail: skill.source,
        state: skill.installed ? m.tools_state_installed() : undefined,
      })),
    },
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
  bind:search
  loading={!shelf.current}
  has={(id) =>
    skills.some(({ name }) => name === id) ||
    market.some((item) => `market:${item.id}` === id)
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
