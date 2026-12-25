<script lang="ts">
  import Archive from '@lucide/svelte/icons/archive'
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore'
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

  async function run(action: () => Promise<unknown>) {
    if (await attempt(action)) onDone()
  }
</script>

{#snippet act(Icon: IconComponent, label: string, onclick: () => void)}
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
  {@render act(
    pinned ? PinOff : Pin,
    pinned ? m.topic_unpin() : m.topic_pin(),
    () => void run(() => topics.pin(keys, !pinned)),
  )}
  {@render act(
    Tag,
    m.topic_tags(),
    () => (desk.question = { type: 'tags', topics: selected }),
  )}
  {@render act(
    archived ? ArchiveRestore : Archive,
    archived ? m.topic_unarchive() : m.topic_archive(),
    () => void run(() => topics.archive(keys, !archived)),
  )}
  {@render act(
    Trash2,
    m.topic_delete(),
    () => (desk.question = { type: 'delete', topics: selected }),
  )}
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
