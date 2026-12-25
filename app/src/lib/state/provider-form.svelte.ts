import type { ModelAPIConfig } from '#lib/types/models.js'
import type { ProviderEndpoint, ProviderRow } from '#lib/types/settings.js'
import { fromJsonText, toJsonText } from '#lib/utils/json-text.js'

function usualAddress(row: ProviderRow): string {
  const asked = row.endpoint_presets?.require_selection && !row.configured
  return asked ? '' : (row.default_api_base ?? '')
}

/**
 * Where models come from, being set up or changed. Without a row it is an
 * endpoint of the user's own.
 */
export class ProviderForm {
  name = $state('')
  key = $state('')
  address = $state('')
  api = $state.raw<ModelAPIConfig | null>(null)
  proxy = $state(false)
  headers = $state('')
  query = $state('')
  body = $state('')
  thinking = $state('')
  region = $state('')
  profile = $state('')

  readonly #before: Record<string, unknown>

  constructor(readonly row?: ProviderRow) {
    if (row) {
      this.name = row.label
      this.address = row.api_base ?? usualAddress(row)
      this.api = row.api ?? null
      this.#fill(row)
    } else {
      this.api = {
        supported_apis: ['chat_completions'],
        preferred_api: 'chat_completions',
      }
    }
    this.#before = row ? this.#values : {}
  }

  get ready(): boolean {
    if (!this.row) return Boolean(this.name.trim() && this.address.trim())
    const locked = this.row.api_key_required && !this.row.configured
    return !locked || this.key.trim() !== ''
  }

  get endpoint(): ProviderEndpoint | undefined {
    const address = this.address.trim().replace(/\/+$/, '')
    return this.row?.endpoint_presets?.choices.find(
      ({ api_base, aliases }) => [api_base, ...aliases].includes(address),
    )
  }

  /**
   * Only what was changed, since a provider takes only what it knows.
   */
  get payload(): Record<string, unknown> {
    const changed = Object.entries(this.#values).filter(
      ([key, value]) =>
        JSON.stringify(value) !== JSON.stringify(this.#before[key]),
    )
    return {
      ...(this.row ? { provider: this.row.name } : { name: this.name }),
      ...Object.fromEntries(changed),
      ...(this.key.trim() && { apiKey: this.key.trim() }),
    }
  }

  /**
   * All that is needed to see whether it answers.
   */
  get connection(): Record<string, unknown> {
    const { apiBase, api, use_proxy, extraHeaders, extraQuery } =
      this.#values
    return {
      provider: this.row?.name ?? 'custom',
      ...(this.key.trim() && { apiKey: this.key.trim() }),
      apiBase,
      api,
      use_proxy,
      extraHeaders,
      extraQuery,
    }
  }

  get #values(): Record<string, unknown> {
    return {
      ...(this.row?.is_custom && { displayName: this.name.trim() }),
      apiBase: this.address.trim(),
      api: this.api,
      use_proxy: this.proxy,
      extraHeaders: fromJsonText(this.headers),
      extraQuery: fromJsonText(this.query),
      extraBody: fromJsonText(this.body),
      ...this.#place,
    }
  }

  get #place() {
    const own = { thinkingStyle: this.thinking }
    if (!this.row) return own
    return { ...own, region: this.region, profile: this.profile }
  }

  #fill(row: Partial<ProviderRow>) {
    this.proxy = row.use_proxy === true
    this.headers = toJsonText(row.extra_headers)
    this.query = toJsonText(row.extra_query)
    this.body = toJsonText(row.extra_body)
    this.#fillPlace(row)
  }

  #fillPlace(row: Partial<ProviderRow>) {
    this.thinking = row.thinking_style ?? ''
    this.region = row.region ?? ''
    this.profile = row.profile ?? ''
  }
}
