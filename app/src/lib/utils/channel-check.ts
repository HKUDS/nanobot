import { m } from '#lib/paraglide/messages.js'
import type { ChannelText } from '#lib/types/channel-pack.js'
import type {
  ChannelSetupContractField,
  ChannelValidationPayload,
} from '#lib/types/channels.js'

const OUTCOMES: Record<string, () => string> = {
  connected: m.channel_check_ok,
  configured: m.channel_check_configured,
  needs_setup: m.channel_check_needs_setup,
  invalid: m.channel_check_invalid,
  unsupported: m.channel_check_unsupported,
}

/**
 * The gateway tells what it found in English, and a channel comes with that
 * in other languages.
 */
export function sayCheck(
  text: ChannelText,
  message: string | undefined,
): string {
  if (!message) return ''
  return text.setup?.checks?.[message] ?? message
}

export function labelOf(text: ChannelText, field: string): string {
  return text.setup?.fields?.[field.replaceAll('.', '_')]?.label ?? field
}

export function outcomeOf({ status, message }: ChannelValidationPayload) {
  return OUTCOMES[status]?.() ?? message ?? status
}

export function whoIs({ identity = {} }: ChannelValidationPayload) {
  return [...new Set([identity.name, identity.workspace, identity.account])]
    .filter(Boolean)
    .join(' · ')
}

/**
 * What stands in the way, one line for each. Fields that are not filled in
 * need no more than their names.
 */
export function troublesOf(
  report: ChannelValidationPayload,
  text: ChannelText,
  fields: readonly ChannelSetupContractField[],
) {
  const known = new Set(fields.map(({ field }) => field))
  return report.checks
    .filter(({ status }) => status === 'fail' || status === 'warn')
    .map(({ id, label, status, message }) => {
      const field = id.replace(/^field:/, '')
      return known.has(field)
        ? { id, status, label: labelOf(text, field), message: '' }
        : {
            id,
            status,
            label: sayCheck(text, label),
            message: sayCheck(text, message),
          }
    })
}
