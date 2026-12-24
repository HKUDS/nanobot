import type { Component, Snippet } from 'svelte'

export type IconComponent = Component<{
  'size'?: number
  'aria-hidden'?: 'true'
}>

/**
 * Spread onto the element that opens an overlay.
 */
export type TriggerProps = Record<string, unknown>
export type TriggerSnippet = Snippet<[TriggerProps]>

export interface OptionItem {
  value: string
  label: string
  description?: string
  icon?: IconComponent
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
      icon?: IconComponent
      shortcut?: string
      /**
       * An exact value at the end of the row.
       */
      fact?: string
      /**
       * Given for one of several choices: whether it is the current one.
       */
      checked?: boolean
      tone?: 'default' | 'danger'
      disabled?: boolean
      onSelect: () => void
    }
  | {
      type: 'menu'
      id: string
      label: string
      icon?: IconComponent
      fact?: string
      items: readonly MenuEntry[]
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
