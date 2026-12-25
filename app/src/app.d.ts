// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
import type { SettingSpot } from '#lib/utils/settings-index.js'

declare global {
  namespace App {
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
    interface PageState {
      /**
       * A setting that was looked for, to be shown on its page.
       */
      setting?: SettingSpot
    }
    // interface Platform {}
  }
}
