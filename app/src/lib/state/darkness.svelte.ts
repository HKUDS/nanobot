import { MediaQuery } from 'svelte/reactivity'

import { preferences } from './preferences.svelte.js'

const system = new MediaQuery('prefers-color-scheme: dark')

/**
 * Whether the dark theme is on, for what is drawn and not styled.
 */
export const darkness = {
  get current(): boolean {
    const { theme } = preferences.all
    return theme === 'system' ? system.current : theme === 'dark'
  },
}
