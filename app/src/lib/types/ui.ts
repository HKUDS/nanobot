import type { Snippet } from 'svelte'

export interface OptionItem {
  value: string
  label: string
  description?: string
  disabled?: boolean
}

export interface DisclosureItem {
  value: string
  label: string
  disabled?: boolean
  content: Snippet
}

export type OverlaySide = 'top' | 'right' | 'bottom' | 'left'
export type OverlayAlign = 'start' | 'center' | 'end'

export type MenuEntry =
  | {
      type?: 'item'
      id: string
      label: string
      shortcut?: string
      tone?: 'default' | 'danger'
      disabled?: boolean
      onSelect: () => void
    }
  | {
      type: 'label'
      id: string
      label: string
    }
  | {
      type: 'separator'
      id: string
    }
