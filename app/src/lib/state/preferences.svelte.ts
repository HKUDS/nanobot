import type { Effect, Ground } from '#lib/types/backdrop.js'
import type { Lens } from '#lib/types/topic.js'
import { recall, remember } from '#lib/utils/storage.js'
import { applyTheme, type ThemePreference } from '#lib/utils/theme.js'

/**
 * Also read by `app.html`, which sets the theme before anything is drawn.
 */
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
  asideWidth: 440,
  lens: 'project' as Lens,
  ground: 'plain' as Ground,
  effect: 'none' as Effect,
  /**
   * Pixels across one cell of the effect.
   */
  cell: 5,
  /**
   * Percent.
   */
  strength: 10,
  groundMoves: true,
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
