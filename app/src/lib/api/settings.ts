import type { SettingsPayload } from '#lib/types/settings.js'

import type { Http } from './http.js'

export function fetchSettings(http: Http): Promise<SettingsPayload> {
  return http.json('/api/settings')
}
