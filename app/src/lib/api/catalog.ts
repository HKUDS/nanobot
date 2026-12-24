import type { CliAppsPayload } from '#lib/types/apps.js'
import type { SlashCommand } from '#lib/types/events.js'
import type { McpPresetsPayload } from '#lib/types/mcp.js'
import type { SkillSummary } from '#lib/types/skills.js'

import type { Http } from './http.js'

interface CommandRow extends Omit<SlashCommand, 'argHint' | 'acceptsArgs'> {
  arg_hint?: string
  accepts_args?: boolean
}

export async function fetchCommands(http: Http): Promise<SlashCommand[]> {
  const body = await http.json<{ commands: CommandRow[] }>('/api/commands')
  return body.commands.map(
    ({ arg_hint: argHint, accepts_args: acceptsArgs, ...command }) => ({
      ...command,
      argHint,
      acceptsArgs: acceptsArgs === true,
    }),
  )
}

export function fetchApps(http: Http): Promise<CliAppsPayload> {
  return http.json('/api/settings/cli-apps')
}

export function fetchServers(http: Http): Promise<McpPresetsPayload> {
  return http.json('/api/settings/mcp-presets')
}

export async function fetchSkills(http: Http): Promise<SkillSummary[]> {
  const body = await http.json<{ skills: SkillSummary[] }>(
    '/api/webui/skills',
  )
  return body.skills
}
