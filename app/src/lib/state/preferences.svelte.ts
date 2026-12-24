import { recall, remember } from '#lib/utils/storage.js'
import { applyTheme, type ThemePreference } from '#lib/utils/theme.js'

const KEY = 'nanobot-webui.settings-preferences'

export type StepsView = 'auto' | 'expanded'
export type EditsView = 'summary' | 'diff'
export type Pace = 'letter' | 'word' | 'phrase'
export type Density = 'comfortable' | 'compact'

const DEFAULTS = {
  theme: 'system' as ThemePreference,
  readingSize: 15,
  codeWrap: true,
  steps: 'auto' as StepsView,
  edits: 'summary' as EditsView,
  pace: 'letter' as Pace,
  notify: false,
  notifyPreview: false,
  notifySound: false,
  sidebarOpen: true,
  sidebarWidth: 272,
  asideWidth: 440,
}

export type PreferenceName = keyof typeof DEFAULTS

/**
 * What belongs to this browser and not to the gateway: how things look and
 * how they announce themselves here.
 */
class Preferences {
  #saved = $state(recall(KEY, DEFAULTS))

  get all(): Readonly<typeof DEFAULTS> {
    return this.#saved
  }

  set<K extends PreferenceName>(name: K, value: (typeof DEFAULTS)[K]) {
    this.#saved[name] = value
    remember(KEY, this.#saved)
    if (name === 'theme') void applyTheme(this.#saved.theme)
  }
}

export const preferences = new Preferences()
