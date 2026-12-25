import type { SettingsPayload } from '#lib/types/settings.js'

export const REPOSITORY = 'https://github.com/HKUDS/nanobot'
export const UPDATING = `${REPOSITORY}/blob/main/docs/quick-start.md#updating`

function versionOf({ version }: SettingsPayload): string {
  const commit = version?.commit ? `(commit ${version.commit})` : ''
  return `${version?.current ?? ''} ${commit}`.trim()
}

function systemOf({ environment }: SettingsPayload): string {
  if (!environment) return ''
  const { os, os_version: version, architecture } = environment
  const name = os === 'Darwin' ? 'macOS' : os
  return `${name} ${version} (${architecture})`
}

/**
 * The form for a new report, with what is known here already filled in.
 */
export function reportLink(settings: SettingsPayload): string {
  const { agent, environment } = settings
  const facts = {
    template: 'bug_report.yml',
    version: versionOf(settings),
    channel: 'WebSocket',
    python_version: environment?.python_version,
    os: systemOf(settings),
    model: agent.model,
    llm_provider: agent.provider,
    browser: navigator.userAgent,
  }
  const known = Object.entries(facts).filter(
    (fact): fact is [string, string] => Boolean(fact[1]),
  )
  return `${REPOSITORY}/issues/new?${new URLSearchParams(known)}`
}
