import type { Gateway } from '#lib/api/gateway.js'
import { fetchHosts, HostsApi } from '#lib/api/hosts.js'
import type {
  HostConnection,
  HostDirectory,
  HostFingerprint,
  HostInspection,
  HostLocation,
  HostProfile,
  SavedHost,
} from '#lib/types/hosts.js'
import { codeOf } from '#lib/utils/host-problem.js'

import { Shelf } from './shelf.svelte.js'

/**
 * How far reaching another computer has come.
 */
export type Stage =
  | { type: 'busy' }
  | { type: 'verify'; key: HostFingerprint }
  | { type: 'choose'; found: HostInspection }
  | { type: 'ready'; url: string }
  | { type: 'problem'; code: string }

/**
 * Other computers with a nanobot on them.
 */
export class Hosts {
  readonly api: HostsApi
  readonly shelf: Shelf<HostDirectory>
  /**
   * The one being reached, while there is something to say about it.
   */
  going = $state.raw<{ id: string; name: string }>()
  stage = $state.raw<Stage>({ type: 'busy' })
  /**
   * The one whose settings are being changed.
   */
  editing = $state.raw<SavedHost>()

  constructor(gateway: Gateway) {
    this.api = new HostsApi(gateway)
    this.shelf = new Shelf(() => fetchHosts(gateway.http, this.connected))
  }

  readonly saved = $derived.by<readonly SavedHost[]>(
    () => this.shelf.current?.profiles ?? [],
  )

  /**
   * One nanobot may be saved more than once, with other keys. The way that
   * is open comes first.
   */
  readonly groups = $derived.by<readonly (readonly SavedHost[])[]>(() =>
    [
      ...Map.groupBy(
        this.saved,
        ({ instance_id: instance, id }) => instance ?? id,
      ).values(),
    ].map((ways) =>
      ways.toSorted((a, b) => Number(b.connected) - Number(a.connected)),
    ),
  )

  readonly connected = $derived.by(() =>
    this.saved.filter(({ connected }) => connected).map(({ id }) => id),
  )

  take(directory: HostDirectory) {
    this.shelf.current = directory
  }

  /**
   * Goes to it, and stops where the user has something to decide.
   */
  async go(id: string, name: string) {
    this.going = { id, name }
    this.stage = { type: 'busy' }
    try {
      const connection = await this.api.connect(id)
      if (this.going?.id === id) this.#arrive(connection)
    } catch (error) {
      await this.#halt(id, codeOf(error))
    }
    await this.shelf.load()
  }

  #arrive({ url }: HostConnection) {
    const { protocol, hostname } = new URL(url)
    if (protocol !== 'http:' || hostname !== '127.0.0.1') {
      this.stage = { type: 'problem', code: 'invalid_remote_url' }
      return
    }
    if (window.open(url, '_blank')) this.going = undefined
    // The browser may want to be asked by a click for each window.
    else this.stage = { type: 'ready', url }
  }

  readonly #turns: Record<string, (id: string) => Promise<Stage>> = {
    host_key_unknown: async (id) => ({
      type: 'verify',
      key: await this.api.fingerprint(id),
    }),
    config_not_found: (id) => this.#look(id),
    location_required: (id) => this.#look(id),
  }

  async #look(id: string): Promise<Stage> {
    return { type: 'choose', found: await this.api.inspect(id) }
  }

  async #halt(id: string, code: string) {
    const fail = (reason: string): Stage => ({
      type: 'problem',
      code: reason,
    })
    const turn = this.#turns[code]
    const stage = turn
      ? await turn(id).catch((error: unknown) => fail(codeOf(error)))
      : fail(code)
    if (this.going?.id === id) this.stage = stage
  }

  async trust() {
    const { going, stage } = this
    if (!going || stage.type !== 'verify') return
    this.stage = { type: 'busy' }
    try {
      await this.api.trust(going.id, stage.key.challenge)
    } catch (error) {
      this.stage = { type: 'problem', code: codeOf(error) }
      return
    }
    await this.go(going.id, going.name)
  }

  async choose({ config_path, runtime_user }: HostLocation) {
    const { going } = this
    const known = this.saved.find(({ id }) => id === going?.id)
    if (!going || !known) return
    await this.api.save(
      { ...profileOf(known), config_path, runtime_user },
      going.id,
    )
    await this.go(going.id, going.name)
  }

  stop() {
    this.going = undefined
  }

  /**
   * Where it is or how to get in has to be told by hand.
   */
  correct() {
    this.editing = this.saved.find(({ id }) => id === this.going?.id)
    this.stop()
  }
}

export function profileOf({
  name,
  host,
  port,
  ssh_config,
  identity_file,
  config_path,
  runtime_user,
}: HostProfile): HostProfile {
  return {
    name,
    host,
    port,
    ssh_config,
    identity_file,
    config_path,
    runtime_user,
  }
}
