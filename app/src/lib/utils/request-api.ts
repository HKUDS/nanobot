import { m } from '#lib/paraglide/messages.js'
import type { ProviderRequestAPI } from '#lib/types/models.js'
import type { OptionItem } from '#lib/types/ui.js'

/**
 * Names of interfaces, which are the same in every language.
 */
const NAMES: Record<ProviderRequestAPI, string> = {
  chat_completions: 'Chat Completions',
  responses: 'Responses',
  anthropic_messages: 'Anthropic Messages',
  bedrock_converse: 'Bedrock Converse',
  transcription: 'Transcription',
}

export function apiOptions(
  apis: readonly ProviderRequestAPI[] | undefined,
  automatic: boolean,
): OptionItem[] {
  const known = (apis ?? []).map((value) => ({
    value,
    label: NAMES[value],
  }))
  return automatic
    ? [{ value: 'auto', label: m.effort_auto() }, ...known]
    : known
}
