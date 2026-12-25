import { getLocale } from '#lib/paraglide/runtime.js'
import type { ChannelForm, ChannelText } from '#lib/types/channel-pack.js'

/**
 * What each channel's own package says about it. A channel is added by
 * adding its package, and nothing here.
 */
const FORMS = import.meta.glob<ChannelForm>(
  '../../../../nanobot/channels/*/webui/form.json',
  { eager: true, import: 'default' },
)
const MARKS = import.meta.glob<string>(
  '../../../../nanobot/channels/*/webui/mark.svg',
  { eager: true, query: '?url', import: 'default' },
)
const TEXTS = import.meta.glob<ChannelText>(
  '../../../../nanobot/channels/*/webui/locales/*.json',
  { import: 'default' },
)

function path(name: string, file: string): string {
  return `../../../../nanobot/channels/${name}/webui/${file}`
}

export function formOf(name: string): ChannelForm {
  return FORMS[path(name, 'form.json')] ?? { sections: {} }
}

export function markOf(name: string): string | undefined {
  return MARKS[path(name, 'mark.svg')]
}

export async function textOf(name: string): Promise<ChannelText> {
  const load =
    TEXTS[path(name, `locales/${getLocale()}.json`)] ??
    TEXTS[path(name, 'locales/en.json')]
  return (await load?.()) ?? {}
}

export function guideOf(form: ChannelForm): string | undefined {
  return (
    form.guide &&
    `https://nanobot.wiki/docs/latest/getting-started/chat-apps#${form.guide}`
  )
}
