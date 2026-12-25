<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import X from '@lucide/svelte/icons/x'

  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { SessionAutomationJob } from '#lib/types/automations.js'
  import type { Topic } from '#lib/types/topic.js'
  import { attempt } from '#lib/utils/attempt.js'

  const host = getHost()
  const desk = getDesk()
  const topics = $derived(host().topics)

  let title = $derived(
    desk.question?.type === 'rename' ? desk.question.topic.title : '',
  )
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
   * Automations that would go with the topic, and must be agreed to.
   */
  let bound = $state.raw<readonly SessionAutomationJob[]>([])

  const doomed = $derived(
    desk.question?.type === 'delete' ? desk.question.topics : [],
  )
  const unused = $derived(topics.tags.filter((tag) => !tags.includes(tag)))

  function close() {
    desk.question = undefined
    bound = []
    newTag = ''
  }

  function rename() {
    const { question } = desk
    if (question?.type !== 'rename') return
    void attempt(() => topics.rename(question.topic.key, title))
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

  async function remove(topic: Topic) {
    const left = await topics.delete(
      topic.key,
      bound.map(({ id }) => id),
    )
    if (left.length > 0) {
      bound = left
      return false
    }
    host().forget(topic.chatId)
    if (page.params.id === topic.chatId) await goto(resolve('/(app)'))
    return true
  }

  async function removeAll() {
    for (const topic of doomed) {
      // Each may stop to ask about its automations.
      // oxlint-disable-next-line no-await-in-loop
      if (!(await remove(topic))) return
    }
    close()
  }
</script>

<Dialog
  open={desk.question?.type === 'rename'}
  title={m.topic_rename()}
  size="sm"
  onOpenChange={(open) => !open && close()}
>
  <form
    onsubmit={(event) => {
      event.preventDefault()
      rename()
    }}
  >
    <Input bind:value={title} aria-label={m.topic_name()} />
    <p class="hint">{m.topic_rename_hint()}</p>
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
  open={desk.question?.type === 'delete' && bound.length === 0}
  title={
    doomed.length === 1
      ? m.topic_delete_title({ title: doomed[0]?.title ?? '' })
      : m.topics_delete_title({ count: doomed.length })
  }
  description={m.topic_delete_text()}
  confirmLabel={m.topic_delete()}
  tone="danger"
  onOpenChange={(open) => !open && close()}
  onConfirm={() => void attempt(removeAll)}
/>

<AlertDialog
  open={bound.length > 0}
  title={m.topic_delete_bound({ count: bound.length })}
  description={bound.map(({ name }) => name).join(', ')}
  confirmLabel={m.topic_delete_all()}
  tone="danger"
  onOpenChange={(open) => !open && close()}
  onConfirm={() => void attempt(removeAll)}
/>

<style>
  @layer components {
    .hint {
      margin-block-start: var(--space-2);
      font-size: var(--text-xs);
      color: var(--ink-3);
    }

    .tags {
      display: flex;
      flex-direction: column;
      gap: var(--space-3);
    }

    ul,
    .known {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-1);
      margin: 0;
      padding: 0;
      list-style: none;
    }

    li {
      display: flex;
      align-items: center;
      gap: 0.25rem;
      height: var(--control-sm);
      padding-inline: 0.5rem 0.25rem;
      border-radius: var(--radius-sm);
      background: var(--well);
      font-size: var(--text-sm);
    }

    li button {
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
