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
import type { Host } from '#lib/state/host.svelte.js'
import type { Topics } from '#lib/state/topics.svelte.js'
import type { Project, Topic } from '#lib/types/topic.js'
import type { MenuEntry } from '#lib/types/ui.js'

import { attempt } from './attempt.js'
import { copyText } from './clipboard.js'
import { archiveTopics, deleteTopics, isBusy, isOwn } from './topic-acts.js'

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
 * Only a folder can have another name here. The home of the agent and
 * channels have one of their own.
 */
export function renameProject(project: Project, desk: Desk): MenuEntry[] {
  if (!project.path || project.id === 'home') return []
  return [
    {
      id: 'rename',
      label: m.project_rename(),
      icon: Pencil,
      onSelect: () => {
        desk.question = { type: 'project', project }
      },
    },
  ]
}

function archiveEntry(topic: Topic, topics: Topics): MenuEntry {
  const { archived } = topic
  return {
    id: 'archive',
    label: archived ? m.topic_unarchive() : m.topic_archive(),
    icon: archived ? ArchiveRestore : Archive,
    disabled: !archived && isBusy(topic),
    onSelect: () => void archiveTopics(topics, [topic], !archived),
  }
}

function deleteEntry(topic: Topic, host: Host, desk: Desk): MenuEntry[] {
  if (!isOwn(topic)) return []
  return [
    {
      id: 'delete',
      label: m.topic_delete(),
      icon: Trash2,
      tone: 'danger',
      onSelect: () => void deleteTopics(host, desk, [topic]),
    },
  ]
}

/**
 * Everything that can be done to a topic from the outside. The same in the
 * list, in the overview and in the topic itself.
 */
export function topicMenu(
  topic: Topic,
  host: Host,
  desk: Desk,
): MenuEntry[] {
  const { topics } = host
  const { key, chatId, pinned } = topic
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
    archiveEntry(topic, topics),
    ...deleteEntry(topic, host, desk),
  ]
}
