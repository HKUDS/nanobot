import type { KeyEvent } from "@opentui/core"
import type { EditablePrompt, Transcript } from "../rendering/transcript"
import { historyEditorCopy, terminalLocale } from "../platform/locale"

interface EditHost {
  getText(): string
  setText(text: string): void
  status(text: string): void
  refresh(): void
  available(): boolean
  replace(sourceId: string, text: string, turnId: string): Promise<void>
  older(): Promise<void>
}

type Selection = { phase: "select"; prompt: EditablePrompt }
type Draft = {
  phase: "edit" | "confirm-replace" | "confirm-discard" | "sending"
  prompt: EditablePrompt
  turnId: string
  pendingText?: string
  pendingDownstreamTurns?: number
}

export class HistoryEditor {
  private state: Selection | Draft | null = null
  private armTimer?: ReturnType<typeof setTimeout>
  constructor(private readonly transcript: Transcript, private readonly host: EditHost) {}

  get phase() { return this.state?.phase }
  get hint(): string {
    const copy = historyEditorCopy(terminalLocale())
    switch (this.phase) {
      case "select": return copy.selectHint
      case "edit": return copy.editHint
      case "confirm-replace": {
        const state = this.state as Draft
        const count = state.pendingDownstreamTurns ?? state.prompt.downstreamTurns
        return copy.confirmReplaceHint(Math.max(1, count))
      }
      case "confirm-discard": return copy.confirmDiscardHint
      case "sending": return copy.sendingHint
      default: return this.armTimer ? copy.armHint : ""
    }
  }

  disarm(): void {
    if (!this.armTimer) return
    clearTimeout(this.armTimer)
    this.armTimer = undefined
    this.host.refresh()
  }

  open(): boolean {
    this.disarm()
    const prompt = this.transcript.selectEditable("latest")
    if (!prompt) {
      this.host.status(historyEditorCopy(terminalLocale()).noEditable)
      return false
    }
    this.state = { phase: "select", prompt }
    this.host.refresh()
    return true
  }

  escape(paired: boolean): void {
    if (!paired && !this.armTimer) {
      this.armTimer = setTimeout(() => this.disarm(), 650)
      this.host.refresh()
      return
    }
    this.open()
  }

  close(): void {
    this.disarm()
    if (!this.state) return
    this.state = null
    this.transcript.clearEditSelection()
    this.host.setText("")
    this.host.refresh()
  }

  handleKey(key: KeyEvent): boolean {
    const state = this.state
    if (!state) return false
    const isCancel = key.name === "escape" || (key.ctrl && key.name === "c")
    const isEnter = !key.ctrl && !key.meta && !key.shift && (key.name === "return" || key.name === "kpenter")

    if (state.phase === "sending") {
      key.preventDefault()
      return true
    }
    if (state.phase === "select") {
      if (isCancel) {
        this.close()
      } else if (!key.ctrl && !key.meta) {
        if (key.name === "up" || key.name === "down") {
          const prompt = this.transcript.selectEditable(key.name === "up" ? -1 : 1)
          if (prompt) state.prompt = prompt
          else if (key.name === "up") void this.host.older().then(() => {
            if (this.state === state) state.prompt = this.transcript.selectEditable(-1) ?? state.prompt
          })
        } else if (isEnter) {
          this.state = { phase: "edit", prompt: state.prompt, turnId: crypto.randomUUID() }
          this.host.setText(state.prompt.content)
          this.host.refresh()
        }
      }
      key.preventDefault()
      return true
    }
    if (state.phase === "confirm-replace") {
      if (isCancel) {
        state.phase = "edit"
        state.pendingText = undefined
        state.pendingDownstreamTurns = undefined
        this.host.refresh()
        key.preventDefault()
        return true
      }
      if (isEnter) {
        key.preventDefault()
        void this.executeReplace(state, state.pendingText ?? this.host.getText())
        return true
      }
      state.phase = "edit"
      state.pendingText = undefined
      state.pendingDownstreamTurns = undefined
      this.host.refresh()
      return true
    }
    if (state.phase === "confirm-discard") {
      if (isCancel) {
        this.close()
        key.preventDefault()
        return true
      }
      if (isEnter) {
        state.phase = "edit"
        this.host.refresh()
        key.preventDefault()
        return true
      }
      state.phase = "edit"
      this.host.refresh()
      return true
    }
    if (isCancel) {
      key.preventDefault()
      if (this.host.getText() !== state.prompt.content) {
        state.phase = "confirm-discard"
        this.host.refresh()
      } else {
        this.close()
      }
      return true
    }
    return true
  }

  async submit(text: string): Promise<void> {
    const state = this.state
    if (!state || state.phase === "select" || state.phase === "sending") return
    if (state.phase === "confirm-discard") {
      state.phase = "edit"
      this.host.refresh()
      return
    }
    if (!this.host.available()) {
      state.phase = "edit"
      state.pendingText = undefined
      state.pendingDownstreamTurns = undefined
      this.host.refresh()
      this.host.status("Wait until the chat is ready to edit")
      return
    }
    if (!text.trim() && !state.prompt.hasMedia) return
    const downstreamTurns = Math.max(
      state.prompt.downstreamTurns,
      this.transcript.downstreamTurns(state.prompt.sourceId),
    )
    if (state.phase === "edit" && downstreamTurns > 0) {
      state.phase = "confirm-replace"
      state.pendingText = text
      state.pendingDownstreamTurns = downstreamTurns
      this.host.refresh()
      return
    }
    await this.executeReplace(state, text)
  }

  private async executeReplace(state: Draft, text: string): Promise<void> {
    if (!this.host.available()) {
      state.phase = "edit"
      state.pendingText = undefined
      state.pendingDownstreamTurns = undefined
      this.host.refresh()
      this.host.status("Wait until the chat is ready to edit")
      return
    }
    if (!text.trim() && !state.prompt.hasMedia) return
    state.phase = "sending"
    state.pendingText = undefined
    state.pendingDownstreamTurns = undefined
    this.host.refresh()
    try {
      await this.host.replace(state.prompt.sourceId, text, state.turnId)
      if (this.state === state) this.close()
    } catch (error) {
      if (this.state !== state) return
      state.phase = "edit"
      this.host.refresh()
      this.host.status(editError(error))
    }
  }
}

function editError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  switch (message) {
    case "edit_session_busy": return "Wait for the current turn before editing"
    case "edit_source_changed": return "Message changed · Esc to select again"
    case "edit_attachments_unavailable": return "Original attachments unavailable"
    case "edit_commands_unsupported": return "Commands cannot be used in an edit"
    case "edit_mentions_unsupported": return "Mentions cannot be used in an edit"
    case "edit_context_unsupported": return "Quoted context cannot be edited"
    default: return `Edit failed: ${message}`
  }
}
