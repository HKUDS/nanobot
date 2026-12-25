<script lang="ts">
  import X from '@lucide/svelte/icons/x'

  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Checkbox from '#lib/components/ui/checkbox.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { letGo } from '#lib/utils/topic-acts.js'

  const host = getHost()
  const desk = getDesk()
  const topics = $derived(host().topics)

  /**
   * What gets another name, and what happens with that name.
   */
  const naming = $derived.by(() => {
    const { question } = desk
    if (question?.type === 'rename') {
      const { key, title } = question.topic
      return {
        title: m.topic_rename(),
        label: m.topic_name(),
        hint: m.topic_rename_hint(),
        name: title,
        save: (name: string) => topics.rename(key, name),
      }
    }
    if (question?.type === 'project') {
      const { id, name: old } = question.project
      return {
        title: m.project_rename(),
        label: m.project_name(),
        hint: m.project_rename_hint(),
        name: old,
        save: (name: string) => topics.renameProject(id, name),
      }
    }
    return undefined
  })
  let name = $derived(naming?.name ?? '')
  /**
   * The tags all of the topics have. Others are left as they are.
   */
  const shared = $derived.by<readonly string[]>(() => {
    if (desk.question?.type !== 'tags') return []
    const [first, ...rest] = desk.question.topics
    return (first?.tags ?? []).filter((tag) =>
      rest.every((topic) => topic.tags.includes(tag)),
    )
  })
  let tags = $derived(shared)
  let newTag = $state('')
  /**
   * Topics whose automations would go too, but for those that are to stay.
   */
  const bound = $derived(
    desk.question?.type === 'bound' ? desk.question.topics : [],
  )
  let doomed = $derived<readonly string[]>(
    bound.map(({ topic }) => topic.key),
  )
  const unused = $derived(topics.tags.filter((tag) => !tags.includes(tag)))

  function close() {
    desk.question = undefined
    newTag = ''
  }

  function rename() {
    const save = naming?.save
    if (save) void attempt(() => save(name))
    close()
  }

  function addTag() {
    const tag = newTag.trim()
    if (tag && !tags.includes(tag)) tags = [...tags, tag]
    newTag = ''
  }

  function saveTags() {
    const { question } = desk
    if (question?.type !== 'tags') return
    addTag()
    const changes = new Map(
      question.topics.map(({ key, tags: had }) => {
        const own = had.filter((tag) => !shared.includes(tag))
        return [key, [...new Set([...own, ...tags])]] as const
      }),
    )
    void attempt(() => topics.tag(changes))
    close()
  }

  function choose(key: string, on: boolean) {
    doomed = on ? [...doomed, key] : doomed.filter((each) => each !== key)
  }

  function removeBound() {
    const list = bound.filter(({ topic }) => doomed.includes(topic.key))
    if (list.length > 0) letGo(host(), desk, list)
  }
</script>

<Dialog
  open={naming !== undefined}
  title={naming?.title}
  size="sm"
  onOpenChange={(open) => !open && close()}
>
  <form
    onsubmit={(event) => {
      event.preventDefault()
      rename()
    }}
  >
    <Input bind:value={name} aria-label={naming?.label} />
    <p class="hint">{naming?.hint}</p>
  </form>
  {#snippet footer()}
    <Button onclick={close}>{m.ui_cancel()}</Button>
    <Button variant="primary" onclick={rename}>{m.ui_save()}</Button>
  {/snippet}
</Dialog>

<Dialog
  open={desk.question?.type === 'tags'}
  title={m.topic_tags()}
  size="sm"
  onOpenChange={(open) => !open && close()}
>
  <form
    class="tags"
    onsubmit={(event) => {
      event.preventDefault()
      addTag()
    }}
  >
    {#if tags.length > 0}
      <ul>
        {#each tags as tag (tag)}
          <li>
            {tag}
            <button
              type="button"
              aria-label={m.topic_tag_remove({ tag })}
              onclick={() => (tags = tags.filter((item) => item !== tag))}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    <Input
      bind:value={newTag}
      placeholder={m.topic_tag_add()}
      aria-label={m.topic_tag_add()}
    />
    {#if unused.length > 0}
      <div class="known">
        {#each unused as tag (tag)}
          <Button size="sm" onclick={() => (tags = [...tags, tag])}>
            {tag}
          </Button>
        {/each}
      </div>
    {/if}
  </form>
  {#snippet footer()}
    <Button onclick={close}>{m.ui_cancel()}</Button>
    <Button variant="primary" onclick={saveTags}>{m.ui_save()}</Button>
  {/snippet}
</Dialog>

<AlertDialog
  open={bound.length > 0}
  title={m.topic_delete_bound()}
  description={m.topic_delete_text()}
  confirmLabel={m.topic_delete()}
  tone="danger"
  onOpenChange={(open) => !open && close()}
  onConfirm={removeBound}
>
  <ul class="bound">
    {#each bound as { topic, jobs } (topic.key)}
      <li>
        <Checkbox
          checked={doomed.includes(topic.key)}
          aria-label={m.topics_select({ title: topic.title })}
          onCheckedChange={(on) => choose(topic.key, on)}
        />
        <span class="what">
          {topic.title}
          <span class="jobs">{jobs.map((job) => job.name).join(', ')}</span>
        </span>
      </li>
    {/each}
  </ul>
</AlertDialog>

<style>
  @layer components {
    .hint {
      margin-block-start: var(--space-2);
      font-size: var(--text-xs);
      color: var(--ink-3);
    }

    .bound {
      display: grid;
      gap: var(--space-3);
      max-height: 16rem;
      margin: 0;
      padding: 0;
      overflow-y: auto;
      list-style: none;

      & li {
        display: flex;
        gap: var(--space-3);
        align-items: start;
      }
    }

    .what {
      display: grid;
      min-width: 0;
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      overflow-wrap: anywhere;
    }

    .jobs {
      color: var(--ink-3);
    }

    .tags {
      display: flex;
      flex-direction: column;
      gap: var(--space-3);
    }

    .tags ul,
    .known {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-1);
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .tags li {
      display: flex;
      align-items: center;
      gap: 0.25rem;
      height: var(--control-sm);
      padding-inline: 0.5rem 0.25rem;
      border-radius: var(--radius-sm);
      background: var(--well);
      font-size: var(--text-sm);
    }

    .tags li button {
      display: grid;
      place-items: center;
      width: 1.25rem;
      height: 1.25rem;
      border-radius: var(--radius-xs);
      color: var(--ink-3);

      &:hover {
        background: var(--well-hover);
        color: var(--ink);
      }
    }
  }
</style>
