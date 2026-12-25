import type {
  FilePreviewPayload,
  FileReferenceMetadata,
} from '#lib/types/files.js'

import { type Http, withQuery } from './http.js'

function addressOf(key: string): string {
  return `/api/sessions/${encodeURIComponent(key)}/file-preview`
}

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
  return http.json(withQuery(addressOf(key), { path }), { signal })
}

/**
 * Where a file is on the gateway's machine, and within the project.
 */
export function locateFile(
  http: Http,
  key: string,
  path: string,
): Promise<FileReferenceMetadata> {
  return http.json(withQuery(addressOf(key), { path, metadata: 1 }))
}
