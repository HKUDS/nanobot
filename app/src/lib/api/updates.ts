import type {
  UpdateChannel,
  UpdateJob,
  UpdateReview,
  VersionCheck,
} from '#lib/types/updates.js'

import type { Gateway } from './gateway.js'
import { type Http, withQuery } from './http.js'

type Told = { job: UpdateJob }

export function checkVersion(http: Http): Promise<VersionCheck> {
  return http.json('/api/settings/version-check?channel_status=1')
}

/**
 * Putting another version on the computer the gateway runs on. Each step is
 * told to it, and it keeps track of how far it came.
 */
export class UpdatesApi {
  constructor(private readonly gateway: Gateway) {}

  #ask<T>(step: string, payload: Record<string, unknown>) {
    return this.gateway.mutate<T>(
      `settings.nanobot.update.${step}`,
      payload,
      60_000,
    )
  }

  channel = (channel: UpdateChannel, revision: number) =>
    this.#ask('channel', { channel, revision })

  plan = () => this.#ask<UpdateReview>('plan', { restart_running: true })

  prepare = (id: string) => this.#ask<Told>('prepare', { id })

  execute = (id: string) =>
    this.#ask<Told>('execute', { id, confirm_restart: true })

  /**
   * Clears away one that stopped before anything was changed.
   */
  settle = (id: string) => this.#ask<Told>('settle', { id })

  job = (id: string) =>
    this.gateway.http.json<Told>(
      withQuery('/api/settings/nanobot-update/job', { id }),
    )
}
