/**
 * How a channel's settings are laid out. It comes with the channel, not
 * with this app.
 */
export interface ChannelForm {
  /**
   * Its part of the guide.
   */
  guide?: string
  /**
   * It can be connected without typing keys: by a code to scan, or on a
   * page of its own.
   */
  connect?: 'code' | 'page'
  /**
   * It is connected to several places, each with people in it.
   */
  accounts?: boolean
  sections: Record<string, string[]>
  /**
   * When a field matters: any of these, each being all that must hold. A
   * leading `!` means anything but.
   */
  when?: Record<string, Record<string, string>[]>
  presets?: Record<string, Record<string, string>>
}

interface FieldText {
  label?: string
  placeholder?: string
  choices?: Record<string, string>
}

export interface ChannelText {
  displayName?: string
  setup?: {
    docsLabel?: string
    officialLabel?: string
    privacyNotice?: string
    sections?: Record<string, string>
    presets?: Record<string, string>
    fields?: Record<string, FieldText>
    /**
     * What a check of this channel says, by its English words.
     */
    checks?: Record<string, string>
  }
  custom?: Record<string, string>
  members?: Record<string, string>
}
