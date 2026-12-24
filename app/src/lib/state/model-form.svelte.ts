import type { ModelAPIConfig, ProviderModel } from '#lib/types/models.js'
import type { ModelPreset } from '#lib/types/settings.js'
import { fromJsonText, toJsonText } from '#lib/utils/json-text.js'

const FRESH: Partial<ModelPreset> = {
  provider: '',
  model: '',
  max_tokens: 'auto',
  temperature: 0.1,
  supports_images: true,
}

/**
 * How requests are made, in the shape the gateway keeps.
 */
export function apiOf(
  choice: string,
  before: ModelAPIConfig | null | undefined,
): ModelAPIConfig | null {
  if (choice === choiceOf(before)) return before ?? null
  const api = choice as ModelAPIConfig['supported_apis'][number]
  return choice ? { supported_apis: [api], preferred_api: api } : null
}

export function choiceOf(api: ModelAPIConfig | null | undefined): string {
  return api?.preferred_api ?? api?.supported_apis.at(0) ?? ''
}

/**
 * A model being set up or changed.
 */
export class ModelForm {
  provider = $state('')
  model = $state('')
  name = $state('')
  window = $state('')
  output = $state('')
  temperature = $state('')
  images = $state(true)
  effort = $state('')
  fast = $state('')
  api = $state('')
  headers = $state('')
  query = $state('')
  body = $state('')
  /**
   * How hard it can think, when the list of models says so.
   */
  efforts = $state.raw<readonly string[]>([])

  readonly #before: Partial<ModelPreset>
  #named: boolean

  constructor(
    before: ModelPreset | undefined,
    private readonly known?: string,
  ) {
    const from = { ...FRESH, ...before }
    this.#before = from
    this.#named = known !== undefined
    this.provider = from.provider ?? ''
    this.model = from.model ?? ''
    this.name = known ?? ''
    this.#fillRequest(from)
    this.#fillLimits(from)
  }

  get ready(): boolean {
    return [this.provider, this.model, this.name].every((text) =>
      text.trim(),
    )
  }

  /**
   * Takes what is known about a model along with its name.
   */
  choose(model: ProviderModel) {
    this.write(model.id)
    this.efforts = model.reasoning_efforts ?? []
    if (model.context_window) this.window = String(model.context_window)
    if (model.input_modalities) {
      this.images = model.input_modalities.includes('image')
    }
  }

  /**
   * It goes by the model until it is given a name of its own.
   */
  write(model: string) {
    this.model = model
    if (!this.#named) this.name = model.split('/').at(-1) ?? model
  }

  rename(name: string) {
    this.name = name
    this.#named = name !== ''
  }

  switchTo(provider: string) {
    if (provider === this.provider) return
    this.provider = provider
    this.api = ''
    this.efforts = []
    this.write('')
  }

  get payload(): Record<string, unknown> {
    const name = this.name.trim()
    return {
      ...(this.known === undefined
        ? { name, append_to_order: true }
        : { name: this.known, new_name: name }),
      include_usage: false,
      provider: this.provider,
      model: this.model.trim(),
      ...this.#limits,
      ...this.#request,
    }
  }

  get #limits() {
    return {
      max_tokens: Number(this.output) || 'auto',
      temperature: Number(this.temperature),
      supports_images: this.images,
      ...(this.window && { context_window_tokens: Number(this.window) }),
    }
  }

  get #request() {
    return {
      reasoning_effort: this.effort,
      ...(this.fast && {
        codex_fast_mode:
          this.fast === 'ultrafast' ? 'ultrafast' : this.fast === 'true',
      }),
      api: apiOf(this.api, this.#before.api),
      extra_headers: fromJsonText(this.headers),
      extra_query: fromJsonText(this.query),
      extra_body: fromJsonText(this.body),
    }
  }

  #fillLimits(from: Partial<ModelPreset>) {
    this.window = String(from.context_window_tokens ?? '')
    this.output =
      from.max_tokens === 'auto' ? '' : String(from.max_tokens ?? '')
    this.temperature = String(from.temperature)
    this.images = from.supports_images !== false
    this.efforts = from.reasoning_effort_values ?? []
  }

  #fillRequest(from: Partial<ModelPreset>) {
    this.effort = from.reasoning_effort ?? ''
    this.fast = String(from.codex_fast_mode ?? '')
    this.api = choiceOf(from.api)
    this.headers = toJsonText(from.extra_headers)
    this.query = toJsonText(from.extra_query)
    this.body = toJsonText(from.extra_body)
  }
}
