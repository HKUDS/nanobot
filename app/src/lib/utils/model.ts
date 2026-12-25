import { m } from '#lib/paraglide/messages.js'
import type { ProviderModel } from '#lib/types/models.js'
import type { SettingsPayload } from '#lib/types/settings.js'

import { hasWords } from './words.js'

const EFFORTS: Record<string, () => string> = {
  auto: m.effort_auto,
  none: m.effort_none,
  minimal: m.effort_minimal,
  low: m.effort_low,
  medium: m.effort_medium,
  high: m.effort_high,
  xhigh: m.effort_xhigh,
  max: m.effort_max,
  ultra: m.effort_ultra,
  persistent: m.effort_persistent,
}

/**
 * How long a model thinks before it answers. Nothing leaves it to the
 * model.
 */
export function effortName(value: string | null | undefined): string {
  if (!value) return m.effort_auto()
  return EFFORTS[value]?.() ?? value
}

type Models = SettingsPayload['model_presets']

/**
 * The model asked for, or the one everything uses.
 */
export function modelOf(
  models: Models,
  preset?: string | null,
): Models[number] | undefined {
  return (
    models.find(({ name }) => name === preset) ??
    models.find(({ active }) => active)
  )
}

/**
 * Whether the model has a provider that can be reached. Until the settings
 * are there, nothing speaks against it.
 */
export function isSetUp(
  settings: SettingsPayload | undefined,
  preset?: string | null,
): boolean {
  if (!settings) return true
  const model = modelOf(settings.model_presets, preset)
  if (!model?.model) return false
  const { provider, resolved_provider: resolved } = model
  const name = provider === 'auto' ? resolved : provider
  return settings.providers.some(
    (row) => row.name === name && row.configured,
  )
}

/**
 * Whether it reads images, or another model stands in for that.
 */
export function readsImages(
  settings: SettingsPayload | undefined,
  preset?: string | null,
): boolean {
  if (!settings) return true
  const model = modelOf(settings.model_presets, preset)
  return (
    model?.supports_images !== false ||
    settings.image_fallback_configured !== false
  )
}

const MOST = 80

/**
 * The models that have every word typed. A provider can have hundreds, so
 * no more than can be looked through.
 */
export function matchingModels(
  models: readonly ProviderModel[],
  typed: string,
): ProviderModel[] {
  return models
    .filter(({ id, label }) => hasWords(typed, [id, label]))
    .slice(0, MOST)
}
