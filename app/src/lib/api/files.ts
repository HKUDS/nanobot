import type { FilePreviewPayload } from '#lib/types/files.js'

import { type Http, withQuery } from './http.js'

/**
 * A file as a topic may see it. Which folders are open to it is for the
 * gateway to say.
 */
export function fetchFile(
  http: Http,
  key: string,
  path: string,
  signal?: AbortSignal,
): Promise<FilePreviewPayload> {
  const url = `/api/sessions/${encodeURIComponent(key)}/file-preview`
  return http.json(withQuery(url, { path }), { signal })
}
