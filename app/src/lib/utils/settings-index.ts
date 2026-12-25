import { m } from '#lib/paraglide/messages.js'

import { type SettingsPlace, settingsPlaces } from './settings-places.js'

type Words = () => string

interface Shelf {
  place: string
  section?: Words
  /**
   * The switch that has to be on for the others to be there.
   */
  under?: Words
  labels: readonly Words[]
}

/**
 * Every setting by the name it has on its page, so that it can be looked
 * for from anywhere.
 */
const SHELVES: readonly Shelf[] = [
  { place: 'look', labels: [m.look_theme, m.look_language] },
  {
    place: 'look',
    section: m.look_ground,
    under: m.look_ground_kind,
    labels: [
      m.look_ground_kind,
      m.look_used,
      m.look_veil,
      m.look_blur,
      m.look_strength,
      m.look_moves,
      m.look_effect,
      m.look_cell,
    ],
  },
  {
    place: 'look',
    section: m.look_reading,
    labels: [
      m.look_size,
      m.look_pace,
      m.look_steps,
      m.look_edits,
      m.look_wrap,
    ],
  },
  {
    place: 'notices',
    labels: [
      m.notices_browser,
      m.notices_preview,
      m.notices_sound,
      m.notices_test,
    ],
  },
  {
    place: 'abilities',
    section: m.abilities_web,
    under: m.abilities_web_use,
    labels: [
      m.abilities_web_use,
      m.abilities_search_with,
      m.abilities_key,
      m.abilities_url,
      m.abilities_results,
      m.abilities_timeout,
      m.abilities_reader,
      m.abilities_proxy,
      m.abilities_agent,
    ],
  },
  {
    place: 'abilities',
    section: m.abilities_images,
    under: m.abilities_images_make,
    labels: [
      m.abilities_images_make,
      m.abilities_provider,
      m.abilities_model,
      m.abilities_ratio,
      m.abilities_size,
      m.abilities_count,
      m.abilities_folder,
    ],
  },
  {
    place: 'abilities',
    section: m.abilities_voice,
    under: m.abilities_dictate,
    labels: [
      m.abilities_dictate,
      m.abilities_provider,
      m.abilities_model,
      m.abilities_spoken,
      m.abilities_longest,
      m.abilities_largest,
    ],
  },
  {
    place: 'safety',
    section: m.safety_access,
    labels: [
      m.safety_default,
      m.safety_everywhere,
      m.safety_local,
      m.safety_ssrf,
    ],
  },
  {
    place: 'safety',
    section: m.safety_commands,
    under: m.safety_exec,
    labels: [
      m.safety_exec,
      m.safety_exec_time,
      m.safety_sandbox,
      m.safety_sandbox_check,
      m.safety_launcher,
      m.safety_ro,
      m.safety_rw,
      m.safety_allow,
      m.safety_deny,
      m.safety_env,
      m.safety_path_first,
      m.safety_path_last,
    ],
  },
  {
    place: 'safety',
    section: m.safety_tools,
    labels: [
      m.safety_files,
      m.safety_apps,
      m.safety_messages,
      m.safety_remote_install,
    ],
  },
  {
    place: 'runtime',
    section: m.runtime_agent,
    labels: [
      m.runtime_iterations,
      m.runtime_subagents,
      m.runtime_retry,
      m.runtime_ttl,
      m.runtime_dream,
      m.runtime_timezone,
      m.runtime_result,
      m.runtime_hint_length,
      m.runtime_langfuse,
    ],
  },
  {
    place: 'runtime',
    section: m.runtime_gateway,
    labels: [
      m.runtime_host,
      m.runtime_port,
      m.runtime_proxy,
      m.runtime_restart_mode,
      m.runtime_config,
      m.runtime_workspace,
    ],
  },
  { place: 'runtime', labels: [m.import_title] },
  {
    place: 'runtime',
    section: m.runtime_cli,
    labels: [
      m.runtime_cli_install,
      m.runtime_cli_run,
      m.runtime_cli_catalog,
    ],
  },
  {
    place: 'usage',
    labels: [
      m.usage_tokens_month,
      m.usage_trend,
      m.usage_calendar,
      m.usage_models,
      m.usage_purpose,
    ],
  },
  {
    place: 'about',
    labels: [
      m.about_version,
      m.update_channel_receive_preview,
      m.about_runs_on,
    ],
  },
]

/**
 * Where a setting is on its page, by the words one sees there.
 */
export interface SettingSpot {
  label: string
  section?: string
  under?: string
}

interface KnownSetting {
  place: SettingsPlace
  spot: SettingSpot
}

export function knownSettings(): KnownSetting[] {
  const places = new Map(settingsPlaces().map((item) => [item.id, item]))
  return SHELVES.flatMap(({ place: id, section, under, labels }) => {
    const place = places.get(id)
    if (!place) return []
    const shared = { section: section?.(), under: under?.() }
    return labels.map((label) => ({
      place,
      spot: { ...shared, label: label() },
    }))
  })
}

function named(
  within: Element,
  selector: string,
  words: string | undefined,
): Element | undefined {
  return [...within.querySelectorAll(selector)].find(
    (node) => node.textContent.trim() === words,
  )
}

/**
 * One that is not there now is stood for by the switch that would show it.
 */
function find(page: Element, spot: SettingSpot): Element | undefined {
  const heading = named(page, '.section h2', spot.section)
  const area = heading?.closest('.section') ?? page
  return (
    named(area, '.label, h2', spot.label) ??
    named(area, '.label', spot.under)
  )
}

const CONTROL = '.control :is(button, input, textarea, a, [tabindex="0"])'

/**
 * Brings a setting into view and into focus.
 */
export function reveal(page: Element, spot: SettingSpot) {
  const name = find(page, spot)
  const field = name?.closest('.field') ?? name
  if (!field) return
  field.scrollIntoView({ block: 'center' })
  field.querySelector<HTMLElement>(CONTROL)?.focus({ preventScroll: true })
  field.animate(
    { backgroundColor: ['var(--ember-soft)', 'transparent'] },
    { duration: 1600, easing: 'ease-in' },
  )
}
