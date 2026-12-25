<script lang="ts">
  import { deleteSkill, fetchSkill, useSkill } from '#lib/api/tools.js'
  import Markdown from '#lib/components/markdown/markdown.svelte'
  import SwitchField from '#lib/components/settings/switch-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import CopyButton from '#lib/components/ui/copy-button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { SkillSummary } from '#lib/types/skills.js'
  import { attempt } from '#lib/utils/attempt.js'

  import DetailHead from './detail-head.svelte'
  import RemoveButton from './remove-button.svelte'

  interface Props {
    skill: SkillSummary
  }

  let { skill }: Props = $props()

  const host = getHost()
  let detail = $derived(fetchSkill(host().gateway.http, skill.name))

  /**
   * What was missing may have been installed meanwhile.
   */
  function checkAgain() {
    detail = fetchSkill(host().gateway.http, skill.name)
    void host().catalog.skills.load()
  }

  /**
   * What stands before the text is for machines, and shown above already.
   */
  function bodyOf(markdown: string): string {
    return markdown.replace(/^---\n[\s\S]*?\n---\n/, '')
  }

  async function turn(on: boolean) {
    const { skills } = await useSkill(host().gateway, skill.name, on)
    host().catalog.skills.current = skills
  }

  function remove() {
    void attempt(async () => {
      const { skills } = await deleteSkill(host().gateway, skill.name)
      host().catalog.skills.current = skills
    })
  }
</script>

<DetailHead
  name={skill.name}
  problem={skill.available ? undefined : skill.unavailable_reason}
  description={skill.description}
>
  {#snippet actions()}
    {#if skill.deletable}
      <RemoveButton
        name={skill.name}
        text={m.skills_delete_text()}
        onRemove={remove}
      />
    {/if}
  {/snippet}
</DetailHead>

<div class="use">
  <SwitchField
    label={m.skills_use()}
    value={skill.enabled !== false}
    onSave={turn}
  />
</div>

{#await
  detail then { requirements, install_options: options, raw_markdown: text }
}
  {const missing = $derived([
    ...requirements.missing_bins,
    ...requirements.missing_env,
  ])}
  {#if missing.length > 0}
    <p class="missing">{m.skills_missing()}: {missing.join(', ')}</p>
    {#each options ?? [] as option (option.id)}
      <p class="command">
        <code>{option.command}</code>
        <CopyButton text={option.command} />
      </p>
    {/each}
    <p class="again">
      <Button size="sm" onclick={checkAgain}>{m.skills_again()}</Button>
    </p>
  {/if}
  <div class="text ui-enter"><Markdown text={bodyOf(text)} /></div>
{:catch error}
  <p class="missing">{error.message}</p>
{/await}

<style>
  .use {
    margin-block: 1rem;
  }

  .missing {
    margin-block-end: 0.5rem;
    font-size: var(--text-sm);
    color: var(--warning);
  }

  .command {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    font-family: var(--font-mono);
    font-size: var(--text-sm);
  }

  .again {
    margin-block: 0.5rem 1rem;
  }

  .text {
    --margin: 0px;
    padding-block-start: 1.5rem;
    border-block-start: 1px solid var(--line);
  }
</style>
