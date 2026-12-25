import type {
  WorkspaceDirectoriesPayload,
  WorkspacesPayload,
} from '#lib/types/workspaces.js'

import type { Gateway } from './gateway.js'
import { type Http, withQuery } from './http.js'

export function fetchWorkspaces(http: Http): Promise<WorkspacesPayload> {
  return http.json('/api/workspaces?locations=1')
}

/**
 * The folders in one, or those next to it that begin the same if the path
 * is not written to its end.
 */
export function listDirectories(
  http: Http,
  path: string,
  hidden: boolean,
): Promise<WorkspaceDirectoriesPayload> {
  return http.json(
    withQuery('/api/workspaces/directories', {
      path,
      hidden: hidden ? 1 : 0,
      partial: 1,
    }),
  )
}

export function favourProject(
  gateway: Gateway,
  path: string,
  favorite: boolean,
): Promise<WorkspacesPayload> {
  return gateway.mutate('workspace.favorite', { path, favorite })
}
