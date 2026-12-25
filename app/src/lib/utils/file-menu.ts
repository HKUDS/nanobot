import AtSign from '@lucide/svelte/icons/at-sign'
import Copy from '@lucide/svelte/icons/copy'
import FileText from '@lucide/svelte/icons/file-text'
import FolderTree from '@lucide/svelte/icons/folder-tree'

import { locateFile } from '#lib/api/files.js'
import { m } from '#lib/paraglide/messages.js'
import type { Room } from '#lib/state/room.svelte.js'
import type { MenuEntry } from '#lib/types/ui.js'

import { attempt } from './attempt.js'
import { copyText } from './clipboard.js'

/**
 * What can be done with a file the agent speaks of. Only the gateway knows
 * where it really is, so it is asked when that is needed.
 */
export function fileMenu(room: Room, path: string): MenuEntry[] {
  function copy(choose: 'path' | 'relative_path') {
    void attempt(async () => {
      const place = await locateFile(room.host.gateway.http, room.key, path)
      await copyText(place[choose] ?? place.path)
    }, m.file_missing())
  }

  const known: MenuEntry[] = [
    {
      id: 'open',
      label: m.agent_open_file(),
      icon: FileText,
      onSelect: () => {
        room.openFile(path)
      },
    },
    {
      id: 'path',
      label: m.file_copy_path(),
      icon: Copy,
      onSelect: () => {
        copy('path')
      },
    },
    {
      id: 'relative',
      label: m.file_copy_relative(),
      icon: FolderTree,
      onSelect: () => {
        copy('relative_path')
      },
    },
  ]
  if (room.quiet) return known
  return [
    ...known,
    {
      id: 'mention',
      label: m.file_mention(),
      icon: AtSign,
      onSelect: () => {
        room.mention(path)
      },
    },
  ]
}
