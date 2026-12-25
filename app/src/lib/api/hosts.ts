import type {
  HostConnection,
  HostDirectory,
  HostDiscovery,
  HostFingerprint,
  HostInspection,
  HostProfile,
  PairInvitation,
  PairPreview,
} from '#lib/types/hosts.js'

import type { Gateway } from './gateway.js'
import { ApiError, type Http } from './http.js'

type WithId<T = object> = HostDirectory & T & { id: string }

/**
 * Only a gateway on this computer reaches out to others.
 */
function isRefused(error: unknown): boolean {
  return error instanceof ApiError && [403, 404].includes(error.status)
}

export async function fetchHosts(
  http: Http,
  check: readonly string[] = [],
): Promise<HostDirectory> {
  const query = new URLSearchParams(check.map((id) => ['check', id]))
  try {
    return await http.json(
      `/api/remote-instances?${query}`.replace(/\?$/, ''),
    )
  } catch (error) {
    if (isRefused(error)) return { available: false, profiles: [] }
    throw error
  }
}

/**
 * Other computers, as the gateway reaches them.
 */
export class HostsApi {
  constructor(private readonly gateway: Gateway) {}

  #ask<T>(action: string, payload: Record<string, unknown> = {}) {
    return this.gateway.mutate<T>(`remote.${action}`, payload, 65_000)
  }

  discover = () => this.#ask<HostDiscovery>('discover')

  save = (profile: HostProfile, id?: string) =>
    this.#ask<WithId>('save', { profile, ...(id && { id }) })

  /**
   * Opens the file chooser of the computer the gateway runs on, which is
   * this one.
   */
  pickFile = () => this.#ask<{ path: string | null }>('pick_file')

  /**
   * Goes the way of another saved computer, or straight there.
   */
  route = (id: string, other: string) =>
    this.#ask<HostDirectory>('pair_route', { id, route_id: other })

  rename = (id: string, name: string) =>
    this.#ask<HostDirectory>('rename', { id, name })

  connect = (id: string) => this.#ask<HostConnection>('connect', { id })

  disconnect = (id: string) =>
    this.#ask<HostDirectory>('disconnect', { id })

  remove = (id: string) => this.#ask<HostDirectory>('remove', { id })

  /**
   * Looks for a nanobot on a computer it can sign in to.
   */
  inspect = (id: string) => this.#ask<HostInspection>('inspect', { id })

  fingerprint = (id: string) =>
    this.#ask<HostFingerprint>('fingerprint', { id })

  trust = (id: string, challenge: string) =>
    this.#ask('trust', { id, challenge })

  invite = (origin: string) =>
    this.#ask<PairInvitation>('pair_start', { return_origin: origin })

  uninvite = (id: string) => this.#ask('pair_cancel', { id })

  preview = (id: string, code: string) =>
    this.#ask<PairPreview>('pair_preview', { id, code })

  pair = (id: string, code: string) =>
    this.#ask<WithId>('pair_finish', { id, code })
}
