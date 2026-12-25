import type {
  ModelRequestAPI,
  ProviderRequestAPI,
} from '#lib/types/models.js'

/**
 * Names of interfaces, which are the same in every language.
 */
export const API_NAMES: Record<ModelRequestAPI, string> = {
  chat_completions: 'Chat Completions',
  responses: 'Responses',
  anthropic_messages: 'Anthropic Messages',
}

/**
 * Some providers have an interface of their own, which leaves no choice.
 */
export function isModelApi(
  api: ProviderRequestAPI,
): api is ModelRequestAPI {
  return api in API_NAMES
}
