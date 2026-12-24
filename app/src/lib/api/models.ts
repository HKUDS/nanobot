import type {
  ModelTrial,
  ProviderConnectionTestPayload,
  ProviderModelsPayload,
} from '#lib/types/models.js'
import type {
  ProviderOAuthCompletionResult,
  ProviderOAuthLoginResult,
} from '#lib/types/settings.js'

import type { Gateway } from './gateway.js'
import { type Http, withQuery } from './http.js'

export function fetchProviderModels(
  http: Http,
  provider: string,
): Promise<ProviderModelsPayload> {
  return http.json(withQuery('/api/settings/provider-models', { provider }))
}

export function testProvider(
  gateway: Gateway,
  payload: Record<string, unknown>,
): Promise<ProviderConnectionTestPayload> {
  return gateway.mutate('settings.provider.test', payload, 60_000)
}

/**
 * Asks a saved model for a short hello.
 */
export function tryModel(
  gateway: Gateway,
  name: string,
): Promise<ModelTrial> {
  return gateway.mutate(
    'settings.model.probe',
    { preset_name: name },
    30_000,
  )
}

export function startSignIn(
  gateway: Gateway,
  provider: string,
): Promise<ProviderOAuthLoginResult> {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(
    location.hostname,
  )
  return gateway.mutate(
    'settings.provider.oauth_login',
    { provider, remote_browser: !local },
    60_000,
  )
}

/**
 * Without an answer it only asks whether the sign-in is through by itself.
 */
export function finishSignIn(
  gateway: Gateway,
  flow: { provider: string; flow_id: string },
  answer?: string,
): Promise<ProviderOAuthCompletionResult> {
  return gateway.mutate(
    'settings.provider.oauth_complete',
    {
      provider: flow.provider,
      flow_id: flow.flow_id,
      ...(answer && { authorization_response: answer }),
    },
    60_000,
  )
}

export function cancelSignIn(
  gateway: Gateway,
  flow: { provider: string; flow_id: string },
): Promise<unknown> {
  return gateway.mutate('settings.provider.oauth_complete', {
    provider: flow.provider,
    flow_id: flow.flow_id,
    cancel: true,
  })
}
