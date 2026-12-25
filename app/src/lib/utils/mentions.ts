import type { CliAppInfo } from '#lib/types/apps.js'
import type { McpPresetInfo } from '#lib/types/mcp.js'
import type {
  OutboundCliAppMention,
  OutboundMcpPresetMention,
  SessionMention,
} from '#lib/types/messages.js'
import type { Topic } from '#lib/types/topic.js'

/**
 * What may stand right before a name, so an address is not taken for one.
 */
const NAMED = /(?<=^|[\s([{,，、;；:：!?！？。])[@$]([\p{L}\p{N}_-]+)/gu

export interface Span {
  start: number
  end: number
  name: string
  sign: string
}

export function namesIn(text: string): Span[] {
  return [...text.matchAll(NAMED)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    name: (match[1] ?? '').toLowerCase(),
    sign: match[0].charAt(0),
  }))
}

export function appMention(app: CliAppInfo): OutboundCliAppMention {
  return {
    name: app.name,
    display_name: app.display_name,
    category: app.category,
    entry_point: app.entry_point,
    logo_url: app.logo_url ?? null,
    brand_color: app.brand_color ?? null,
  }
}

export function serverMention(
  server: McpPresetInfo,
): OutboundMcpPresetMention {
  return {
    name: server.name,
    display_name: server.display_name,
    category: server.category,
    transport: server.transport,
    status: server.status,
    configured: server.configured,
    logo_url: server.logo_url ?? null,
    brand_color: server.brand_color ?? null,
  }
}

export function topicMention({
  key,
  title,
  session,
}: Topic): SessionMention | undefined {
  const { handle } = session
  if (!handle) return undefined
  return { id: handle.id, name: handle.name, session_key: key, title }
}
