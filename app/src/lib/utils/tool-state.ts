import { m } from '#lib/paraglide/messages.js'
import type { CliAppInfo } from '#lib/types/apps.js'
import type { McpPresetInfo } from '#lib/types/mcp.js'

const RUNNING: Record<string, () => string> = {
  connected: m.tools_state_connected,
  connecting: m.tools_state_connecting,
  failed: m.tools_state_failed,
}

const STANDING: Record<string, () => string> = {
  missing_credentials: m.tools_state_key,
  authorization_required: m.tools_state_sign,
  missing_dependency: m.tools_state_missing,
  coming_soon: m.tools_state_soon,
}

export function serverState(server: McpPresetInfo): string | undefined {
  if (!server.installed) {
    return server.install_supported ? undefined : m.tools_state_soon()
  }
  const standing = STANDING[server.status] ?? RUNNING[runningOf(server)]
  return (standing ?? m.tools_state_ready)()
}

function runningOf(server: McpPresetInfo): string {
  return server.runtime_status ?? ''
}

export function appState(app: CliAppInfo): string | undefined {
  if (app.installed) {
    return app.available
      ? m.tools_state_installed()
      : m.tools_state_missing()
  }
  return app.install_supported ? undefined : m.tools_state_cannot()
}

/**
 * Whether all the words are somewhere in these texts.
 */
export function matches(
  search: string,
  ...texts: readonly (string | undefined)[]
): boolean {
  const text = texts.join(' ').toLowerCase()
  return search
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word))
}
