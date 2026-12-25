import type { CliAppsPayload } from '#lib/types/apps.js'
import type {
  McpOAuthFlowPayload,
  McpPresetAction,
  McpPresetsPayload,
} from '#lib/types/mcp.js'
import type {
  MarketplaceSkillSummary,
  SkillActionPayload,
  SkillDetail,
  SkillInstallPayload,
  SkillsSearchPayload,
  SkillsTrendsPayload,
  SkillsTrendingPayload,
} from '#lib/types/skills.js'

import type { Gateway } from './gateway.js'
import { type Http, withQuery } from './http.js'

/**
 * Something may have to be downloaded.
 */
const LONG = 600_000

type Values = Record<string, unknown>

export function changeApp(
  gateway: Gateway,
  action: 'install' | 'update' | 'uninstall' | 'test',
  name: string,
): Promise<CliAppsPayload> {
  return gateway.mutate(`settings.cli_app.${action}`, { name }, LONG)
}

export function changeServer(
  gateway: Gateway,
  action: McpPresetAction | 'custom' | 'import' | 'tools',
  values: Values,
): Promise<McpPresetsPayload> {
  return gateway.mutate(`settings.mcp.${action}`, values, 120_000)
}

export function startServerSignIn(
  gateway: Gateway,
  values: Values,
): Promise<McpOAuthFlowPayload> {
  return gateway.mutate('settings.mcp.oauth_start', values, 60_000)
}

export function fetchServerSignIn(
  http: Http,
  flowId: string,
): Promise<McpOAuthFlowPayload> {
  return http.json(
    withQuery('/api/settings/mcp-oauth/status', { flow_id: flowId }),
  )
}

export function finishServerSignIn(
  gateway: Gateway,
  flowId: string,
  address: string,
): Promise<McpOAuthFlowPayload> {
  return gateway.mutate('settings.mcp.oauth_complete', {
    flow_id: flowId,
    callback_url: address,
  })
}

export function cancelServerSignIn(
  gateway: Gateway,
  flowId: string,
): Promise<unknown> {
  return gateway.mutate('settings.mcp.oauth_cancel', { flow_id: flowId })
}

export function fetchSkill(http: Http, name: string): Promise<SkillDetail> {
  return http.json(`/api/webui/skills/${encodeURIComponent(name)}`)
}

export function useSkill(
  gateway: Gateway,
  name: string,
  enabled: boolean,
): Promise<SkillActionPayload> {
  return gateway.mutate('skill.update', { name, enabled })
}

export function deleteSkill(
  gateway: Gateway,
  name: string,
): Promise<SkillActionPayload> {
  return gateway.mutate('skill.delete', { name })
}

/**
 * The markets do not look for a single letter.
 */
const isSearch = (text: string) => !/^[\x20-\x7e]?$/u.test(text)

export function findSkills(
  http: Http,
  text: string,
): Promise<SkillsSearchPayload | SkillsTrendingPayload> {
  const provider = 'all'
  return http.json(
    isSearch(text)
      ? withQuery('/api/webui/skills/search', { q: text, provider })
      : withQuery('/api/webui/skills/trending', { provider }),
  )
}

/**
 * How many installed it each week. Only one of the markets knows.
 */
export async function fetchSkillWeeks(
  http: Http,
  { provider, source, skill_id }: MarketplaceSkillSummary,
): Promise<readonly number[]> {
  if (provider !== 'skills_sh') return []
  const id = `${source}/${skill_id}`
  const { trends } = await http.json<SkillsTrendsPayload>(
    withQuery('/api/webui/skills/trends', { id }),
  )
  return trends[id] ?? []
}

export function installSkill(
  gateway: Gateway,
  { provider, source, skill_id, version }: MarketplaceSkillSummary,
): Promise<SkillInstallPayload> {
  return gateway.mutate(
    'skill.install',
    { provider, source, skill: skill_id, ...(version && { version }) },
    LONG,
  )
}
