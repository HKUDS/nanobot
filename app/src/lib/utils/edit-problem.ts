import { m } from '#lib/paraglide/messages.js'

import { messageOf } from './guard.js'

/**
 * Why the gateway did not take another version of a message.
 */
const PROBLEMS: Record<string, () => string> = {
  edit_session_busy: m.edit_busy,
  edit_history_changed: m.edit_busy,
  edit_source_changed: m.edit_gone,
  edit_attachments_unavailable: m.edit_attachment,
  edit_invalid_request: m.edit_again,
  edit_request_conflict: m.edit_again,
  edit_text_too_large: m.edit_long,
  edit_commands_unsupported: m.edit_plain,
  edit_context_unsupported: m.edit_plain,
  edit_mentions_unsupported: m.edit_plain,
  edit_plain_text_only: m.edit_plain,
}

export function editProblem(error: unknown): string {
  const text = messageOf(error)
  return PROBLEMS[text]?.() ?? text
}

/**
 * Only plain words can be sent again. Commands are not a part of the
 * conversation.
 */
export function canRewrite(text: string): boolean {
  return !/^\s*[/!]|(?:^|\s)@[\p{L}\p{N}_-]+/u.test(text)
}
