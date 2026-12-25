import { goto } from '$app/navigation'
import { resolve } from '$app/paths'
import ArrowLeft from '@lucide/svelte/icons/arrow-left'
import ArrowRight from '@lucide/svelte/icons/arrow-right'
import Columns3 from '@lucide/svelte/icons/columns-3'
import Grid2x2 from '@lucide/svelte/icons/grid-2x2'
import LayoutDashboard from '@lucide/svelte/icons/layout-dashboard'
import LayoutPanelLeft from '@lucide/svelte/icons/layout-panel-left'
import Rows3 from '@lucide/svelte/icons/rows-3'
import SquarePen from '@lucide/svelte/icons/square-pen'

import { m } from '#lib/paraglide/messages.js'
import type { PaneSet } from '#lib/state/topics.svelte.js'
import type { Topic } from '#lib/types/topic.js'
import type { IconComponent, MenuEntry } from '#lib/types/ui.js'
import type { WorkbenchLayout } from '#lib/types/workspaces.js'

const ARRANGEMENTS: readonly {
  id: WorkbenchLayout
  label: () => string
  icon: IconComponent
}[] = [
  { id: 'columns', label: m.pane_columns, icon: Columns3 },
  { id: 'rows', label: m.pane_rows, icon: Rows3 },
  { id: 'grid', label: m.pane_grid, icon: Grid2x2 },
  { id: 'main-stack', label: m.pane_stack, icon: LayoutPanelLeft },
  { id: 'bsp', label: m.pane_halves, icon: LayoutDashboard },
]

/**
 * How the panes share the page.
 */
export function layoutMenu(
  layout: WorkbenchLayout,
  onLayout: (layout: WorkbenchLayout) => void,
): MenuEntry[] {
  return [
    { type: 'label', id: 'layout', label: m.pane_layout() },
    ...ARRANGEMENTS.map(({ id, label, icon }) => ({
      id,
      label: label(),
      icon,
      checked: id === layout,
      onSelect: () => {
        onLayout(id)
      },
    })),
  ]
}

/**
 * What could stand beside a topic: a new one, or one of these.
 */
export function besideMenu(
  chatId: string,
  topics: readonly Topic[],
  onAdd: (chatId: string) => void,
): MenuEntry[] {
  const query = new URLSearchParams({ beside: chatId })
  return [
    { type: 'label', id: 'beside', label: m.pane_drop() },
    {
      id: 'new',
      label: m.pane_new(),
      icon: SquarePen,
      onSelect: () => void goto(`${resolve('/(app)')}?${query}`),
    },
    ...topics.map((topic) => ({
      id: topic.key,
      label: topic.title,
      onSelect: () => {
        onAdd(topic.chatId)
      },
    })),
  ]
}

/**
 * Changes places with a neighbour. The first pane is the page itself, and
 * stays.
 */
export function moveMenu(
  chatId: string,
  { others }: PaneSet,
  onMove: (others: string[]) => void,
): MenuEntry[] {
  const at = others.indexOf(chatId)
  const swap = (to: number) => {
    const other = others[to]
    if (other) onMove(others.with(to, chatId).with(at, other))
  }
  return [
    {
      id: 'earlier',
      label: m.pane_earlier(),
      icon: ArrowLeft,
      disabled: at < 1,
      onSelect: () => {
        swap(at - 1)
      },
    },
    {
      id: 'later',
      label: m.pane_later(),
      icon: ArrowRight,
      disabled: at === others.length - 1,
      onSelect: () => {
        swap(at + 1)
      },
    },
  ]
}
