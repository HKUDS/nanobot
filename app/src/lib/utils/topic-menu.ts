import Archive from '@lucide/svelte/icons/archive'
import ArchiveRestore from '@lucide/svelte/icons/archive-restore'
import Columns2 from '@lucide/svelte/icons/columns-2'
import Link from '@lucide/svelte/icons/link'
import Pencil from '@lucide/svelte/icons/pencil'
import Pin from '@lucide/svelte/icons/pin'
import PinOff from '@lucide/svelte/icons/pin-off'
import Tag from '@lucide/svelte/icons/tag'
import Trash2 from '@lucide/svelte/icons/trash-2'

import { m } from '#lib/paraglide/messages.js'
import type { Desk } from '#lib/state/desk.svelte.js'
import type { Topics } from '#lib/state/topics.svelte.js'
import type { Topic } from '#lib/types/topic.js'
import type { MenuEntry } from '#lib/types/ui.js'

import { attempt } from './attempt.js'
import { copyText } from './clipboard.js'

function besideEntry(chatId: string, { openBeside }: Desk): MenuEntry[] {
  if (!openBeside) return []
  return [
    {
      id: 'beside',
      label: m.pane_drop(),
      icon: Columns2,
      onSelect: () => {
        openBeside(chatId)
      },
    },
  ]
}

/**
 * Everything that can be done to a topic from the outside. The same in the
 * list, in the overview and in the topic itself.
 */
export function topicMenu(
  topic: Topic,
  topics: Topics,
  desk: Desk,
): MenuEntry[] {
  const { key, chatId, pinned, archived } = topic
  return [
    {
      id: 'pin',
      label: pinned ? m.topic_unpin() : m.topic_pin(),
      icon: pinned ? PinOff : Pin,
      onSelect: () => void attempt(() => topics.pin([key], !pinned)),
    },
    {
      id: 'rename',
      label: m.topic_rename(),
      icon: Pencil,
      onSelect: () => {
        desk.question = { type: 'rename', topic }
      },
    },
    {
      id: 'tags',
      label: m.topic_tags(),
      icon: Tag,
      onSelect: () => {
        desk.question = { type: 'tags', topics: [topic] }
      },
    },
    ...besideEntry(chatId, desk),
    {
      id: 'link',
      label: m.topic_copy_link(),
      icon: Link,
      onSelect: () => {
        const link = `/t/${encodeURIComponent(chatId)}`
        void copyText(new URL(link, location.origin).href)
      },
    },
    { type: 'separator', id: 'rule' },
    {
      id: 'archive',
      label: archived ? m.topic_unarchive() : m.topic_archive(),
      icon: archived ? ArchiveRestore : Archive,
      onSelect: () => void attempt(() => topics.archive([key], !archived)),
    },
    {
      id: 'delete',
      label: m.topic_delete(),
      icon: Trash2,
      tone: 'danger',
      onSelect: () => {
        desk.question = { type: 'delete', topics: [topic] }
      },
    },
  ]
}
