import { m } from '#lib/paraglide/messages.js'
import type {
  ProjectDirectory,
  WorkspacesPayload,
} from '#lib/types/workspaces.js'

import { samePath } from './path.js'

interface Shelf {
  name: string
  folders: readonly ProjectDirectory[]
}

/**
 * Where everything on the machine is: its drives, or the one root it has.
 */
function rootsOf({ locations, host }: WorkspacesPayload) {
  const { name, platform } = host ?? { name: '/', platform: '' }
  if (platform !== 'Windows' || !locations) return [{ name, path: '/' }]
  return locations.drives.map((drive) => ({
    name: drive.name || drive.path,
    path: drive.path,
  }))
}

function locationsOf(workspaces: WorkspacesPayload): ProjectDirectory[] {
  const { locations } = workspaces
  if (!locations) return []
  const { home, desktop } = locations
  return [
    { name: m.folder_home(), path: home },
    ...(desktop ? [{ name: m.folder_desktop(), path: desktop }] : []),
    ...rootsOf(workspaces),
  ]
}

/**
 * Folders worth going to at once, by why they are.
 */
export function folderShelves(workspaces: WorkspacesPayload): Shelf[] {
  const { favorite_projects: liked = [], recent_projects: recent = [] } =
    workspaces
  const others = recent.filter(
    ({ path }) => !liked.some((project) => samePath(project.path, path)),
  )
  return [
    { name: m.folder_places(), folders: locationsOf(workspaces) },
    { name: m.folder_favourites(), folders: liked },
    { name: m.folder_recent(), folders: others },
  ].filter(({ folders }) => folders.length > 0)
}
