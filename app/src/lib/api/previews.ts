import type { LinkFacts } from '#lib/types/markdown.js'

import type { Http } from './http.js'

/**
 * The gateway looks the page up, so this browser does not visit it.
 */
export function fetchLinkFacts(
  http: Http,
  url: string,
): Promise<LinkFacts> {
  return http.json('/api/link-preview', { body: { url } })
}
