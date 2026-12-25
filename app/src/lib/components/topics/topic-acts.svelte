<script lang="ts">
  import { goto } from '$app/navigation'
  import Archive from '@lucide/svelte/icons/archive'
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore'
  import Columns2 from '@lucide/svelte/icons/columns-2'
  import Pin from '@lucide/svelte/icons/pin'
  import PinOff from '@lucide/svelte/icons/pin-off'
  import Tag from '@lucide/svelte/icons/tag'
  import Trash2 from '@lucide/svelte/icons/trash-2'
  import X from '@lucide/svelte/icons/x'

  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { Topic } from '#lib/types/topic.js'
  import type { IconComponent } from '#lib/types/ui.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { topicLink } from '#lib/utils/links.js'
  import { MAX_PANES } from '#lib/utils/pane-layout.js'
  import {
    archiveTopics,
    deleteTopics,
    isOwn,
  } from '#lib/utils/topic-acts.js'

  interface Props {
    selected: readonly Topic[]
    archived: boolean
    onDone: () => void
  }

  let { selected, archived, onDone }: Props = $props()

  const host = getHost()
  const desk = getDesk()
  const topics = $derived(host().topics)

  const keys = $derived(selected.map(({ key }) => key))
  const pinned = $derived(selected.every((topic) => topic.pinned))

  async function pin() {
    if (await attempt(() => topics.pin(keys, !pinned))) onDone()
  }

  async function archive() {
    if (await archiveTopics(topics, selected, !archived)) onDone()
  }

  const [first, ...rest] = $derived(selected.map(({ chatId }) => chatId))
  const fits = $derived(
    !archived && rest.length > 0 && selected.length <= MAX_PANES,
  )

  async function openTogether() {
    if (!first) return
    const to = first
    const set = { ...topics.beside(to), others: rest, ratios: [] }
    if (await attempt(() => topics.setBeside(to, set))) {
      await goto(topicLink(to))
    }
  }

  function remove() {
    void deleteTopics(host(), desk, selected)
    onDone()
  }
</script>

{#snippet act(Icon: IconComponent, label: string, onclick: () => unknown)}
  <Button variant="ghost" {onclick} aria-label={label}>
    <Icon size={16} aria-hidden="true" />
    <span class="word">{label}</span>
  </Button>
{/snippet}

<!-- What can be done to several topics at once. -->
<div class="acts" role="toolbar" aria-label={m.topics_acts()}>
  <Button variant="ghost" icon aria-label={m.ui_cancel()} onclick={onDone}>
    <X size={16} aria-hidden="true" />
  </Button>
  <span class="count" role="status">
    {m.topics_selected({ count: selected.length })}
  </span>
  {#if fits}
    {@render act(Columns2, m.pane_together(), openTogether)}
  {/if}
  {@render act(
    pinned ? PinOff : Pin,
    pinned ? m.topic_unpin() : m.topic_pin(),
    pin,
  )}
  {@render act(
    Tag,
    m.topic_tags(),
    () => (desk.question = { type: 'tags', topics: selected }),
  )}
  {@render act(
    archived ? ArchiveRestore : Archive,
    archived ? m.topic_unarchive() : m.topic_archive(),
    archive,
  )}
  {#if selected.some(isOwn)}
    {@render act(Trash2, m.topic_delete(), remove)}
  {/if}
</div>

<style>
  @layer components {
    .acts {
      display: flex;
      gap: 0.125rem;
      align-items: center;
      min-width: 0;
    }

    .count {
      margin-inline: 0.25rem auto;
      font-size: var(--text-sm);
      font-weight: 500;
      white-space: nowrap;
    }

    @media (width < 60rem) {
      .word {
        display: none;
      }
    }
  }
</style>
