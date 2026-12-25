import {
  fetchApps,
  fetchCommands,
  fetchServers,
  fetchSkills,
} from '#lib/api/catalog.js'
import type { Http } from '#lib/api/http.js'

import { Shelf } from './shelf.svelte.js'

/**
 * Everything that can be called by name: commands, skills, apps, servers.
 */
export class Catalog {
  readonly commands
  readonly skills
  readonly apps
  readonly servers

  constructor(http: Http) {
    this.commands = new Shelf(() => fetchCommands(http))
    this.skills = new Shelf(() => fetchSkills(http))
    this.apps = new Shelf(() => fetchApps(http))
    this.servers = new Shelf(() => fetchServers(http))
  }

  want() {
    this.commands.want()
    this.skills.want()
    this.apps.want()
    this.servers.want()
  }

  readonly usableApps = $derived.by(() =>
    (this.apps.current?.apps ?? []).filter(({ installed }) => installed),
  )

  readonly usableServers = $derived.by(() =>
    (this.servers.current?.presets ?? []).filter(
      ({ installed, configured, enabled }) =>
        installed && configured && enabled !== false,
    ),
  )

  readonly usableSkills = $derived.by(() =>
    (this.skills.current ?? []).filter(
      ({ enabled, available }) => enabled !== false && available,
    ),
  )
}
