import {
  answerPairing,
  configureChannel,
  fetchFeatures,
  fetchPairing,
  switchFeature,
} from '#lib/api/channels.js'
import type { Gateway } from '#lib/api/gateway.js'
import type {
  NanobotFeatureInfo,
  NanobotFeaturesPayload,
  PairingPayload,
} from '#lib/types/channels.js'

import { Shelf } from './shelf.svelte.js'

/**
 * The places people can talk to nanobot from, and who asks to.
 */
export class Channels {
  readonly features: Shelf<NanobotFeaturesPayload>
  readonly pairing: Shelf<PairingPayload>
  readonly all = $derived.by(() =>
    (this.features.current?.features ?? []).filter(
      ({ type, settings_visible, name }) =>
        type === 'channel' &&
        settings_visible !== false &&
        name !== 'websocket',
    ),
  )

  constructor(
    private readonly gateway: Gateway,
    /**
     * A change may ask for a restart.
     */
    private readonly onChange: (payload: NanobotFeaturesPayload) => void,
  ) {
    this.features = new Shelf(() => fetchFeatures(gateway.http))
    this.pairing = new Shelf(() => fetchPairing(gateway.http))
  }

  find(name: string): NanobotFeatureInfo | undefined {
    return this.all.find((channel) => channel.name === name)
  }

  load() {
    void this.features.load()
    void this.pairing.load()
  }

  async turn(name: string, on: boolean, instance?: string) {
    this.take(
      await switchFeature(this.gateway, on, {
        name,
        ...(instance && { instance_id: instance }),
      }),
    )
  }

  async configure(payload: Parameters<typeof configureChannel>[1]) {
    const { nanobot_features: features } = await configureChannel(
      this.gateway,
      payload,
    )
    if (features) this.take(features)
    else await this.features.load()
  }

  async answer(code: string, allowed: boolean) {
    this.pairing.current = await answerPairing(this.gateway, code, allowed)
  }

  take(payload: NanobotFeaturesPayload) {
    this.features.current = payload
    this.onChange(payload)
    const { last_action: result } = payload
    if (result && !result.ok) throw new Error(result.message)
  }
}
