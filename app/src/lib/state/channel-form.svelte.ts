import type { ChannelForm } from '#lib/types/channel-pack.js'
import type {
  ChannelSetupContractField,
  NanobotChannelInstanceInfo,
  NanobotFeatureInfo,
} from '#lib/types/channels.js'

type Source = Pick<
  NanobotFeatureInfo | NanobotChannelInstanceInfo,
  'config_values' | 'configured_fields'
>

function holds(wanted: string, value: string): boolean {
  return wanted.startsWith('!')
    ? value !== wanted.slice(1)
    : value === wanted
}

/**
 * What is typed into a channel's settings before it is saved.
 */
export class ChannelDraft {
  #typed = $state<Record<string, string>>({})
  readonly fields: readonly ChannelSetupContractField[]

  constructor(
    readonly name: string,
    fields: readonly ChannelSetupContractField[],
    private readonly form: ChannelForm,
    private readonly source: Source,
  ) {
    this.fields = fields
  }

  get(field: ChannelSetupContractField): string {
    return (
      this.#typed[field.key] ??
      this.source.config_values?.[field.key] ??
      field.default_value ??
      ''
    )
  }

  set(field: ChannelSetupContractField, value: string) {
    this.#typed[field.key] = value
  }

  fill(values: Record<string, string>) {
    for (const [field, value] of Object.entries(values)) {
      this.#typed[`channels.${this.name}.${field}`] = value
    }
  }

  isSaved(field: ChannelSetupContractField): boolean {
    return this.source.configured_fields?.includes(field.key) === true
  }

  isShown(field: ChannelSetupContractField): boolean {
    const cases = this.form.when?.[field.field]
    return !cases || cases.some((all) => this.#matches(all))
  }

  get changed(): boolean {
    return Object.keys(this.#changes).length > 0
  }

  /**
   * Needed, and neither saved nor typed.
   */
  get missing(): readonly ChannelSetupContractField[] {
    return this.fields.filter(
      (field) =>
        field.required && !this.isSaved(field) && !this.get(field).trim(),
    )
  }

  /**
   * What is to be saved: what was typed, and what is needed and was only
   * suggested so far.
   */
  get values(): Record<string, string> {
    const suggested = this.fields
      .filter((field) => field.required && !this.isSaved(field))
      .map((field) => [field.key, this.get(field)] as const)
      .filter(([, value]) => value !== '')
    return { ...Object.fromEntries(suggested), ...this.#changes }
  }

  get #changes(): Record<string, string> {
    return Object.fromEntries(
      Object.entries(this.#typed).filter(
        ([key, value]) =>
          value !== (this.source.config_values?.[key] ?? ''),
      ),
    )
  }

  clear() {
    this.#typed = {}
  }

  #matches(all: Record<string, string>): boolean {
    return Object.entries(all).every(([name, wanted]) => {
      const field = this.fields.find((item) => item.field === name)
      return !field || holds(wanted, this.get(field))
    })
  }
}
