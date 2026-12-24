import type {
  ChannelConfigurePayload,
  ChannelConnectPayload,
  ChannelValidationPayload,
  NanobotFeaturesPayload,
  PairingPayload,
} from '#lib/types/channels.js'

import type { Gateway } from './gateway.js'
import type { Http } from './http.js'

/**
 * A channel may have to be downloaded first.
 */
const LONG = 600_000

type Values = Record<string, string | null>
type Extra = Record<string, unknown>

export function fetchFeatures(http: Http): Promise<NanobotFeaturesPayload> {
  return http.json('/api/settings/nanobot-features')
}

export function fetchPairing(http: Http): Promise<PairingPayload> {
  return http.json('/api/settings/pairing')
}

export function answerPairing(
  gateway: Gateway,
  code: string,
  allowed: boolean,
): Promise<PairingPayload> {
  const verb = allowed ? 'approve' : 'deny'
  return gateway.mutate(`settings.pairing.${verb}`, { code })
}

export function switchFeature(
  gateway: Gateway,
  on: boolean,
  payload: { name: string; instance_id?: string },
): Promise<NanobotFeaturesPayload> {
  const verb = on ? 'enable' : 'disable'
  return gateway.mutate(`settings.feature.${verb}`, payload, LONG)
}

export function configureChannel(
  gateway: Gateway,
  payload: {
    name: string
    values: Values
    enable?: boolean
    instance_id?: string
  },
): Promise<ChannelConfigurePayload> {
  return gateway.mutate('settings.channel.configure', payload, LONG)
}

export function validateChannel(
  gateway: Gateway,
  payload: { name: string; values: Values; instance_id?: string },
): Promise<ChannelValidationPayload> {
  return gateway.mutate('settings.channel.validate', payload, 60_000)
}

export function startConnect<T = ChannelConnectPayload>(
  gateway: Gateway,
  channel: string,
  extra: Extra = {},
): Promise<T> {
  return gateway.mutate(
    'settings.channel.connect.start',
    { ...extra, channel },
    LONG,
  )
}

export function pollConnect(
  gateway: Gateway,
  channel: string,
  sessionId: string,
  extra: Extra = {},
): Promise<ChannelConnectPayload> {
  return gateway.mutate(
    'settings.channel.connect.poll',
    { ...extra, channel, session_id: sessionId },
    LONG,
  )
}

export function cancelConnect(
  gateway: Gateway,
  channel: string,
  sessionId: string,
): Promise<unknown> {
  return gateway.mutate('settings.channel.connect.cancel', {
    channel,
    session_id: sessionId,
  })
}
