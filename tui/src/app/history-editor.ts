import type { KeyEvent } from "@opentui/core"
import type { EditablePrompt, Transcript } from "../rendering/transcript"

interface EditHost {
  setText(text: string): void
  status(text: string): void
  refresh(): void
  available(): boolean
  replace(sourceId: string, text: string, turnId: string): Promise<void>
  older(): Promise<void>
}

type Selection = { phase: "select"; prompt: EditablePrompt }
type Draft = { phase: "edit" | "sending"; prompt: EditablePrompt; turnId: string }

/** Entering the editor is non-destructive. Only submitting a draft calls chat.edit. */
export class HistoryEditor {
  private state: Selection | Draft | null = null
  private armTimer?: ReturnType<typeof setTimeout>
  constructor(private readonly transcript: Transcript, private readonly host: EditHost) {}

  get phase() { return this.state?.phase }
  get hint(): string {
    switch (this.phase) {
      case "select": return "↑↓ choose message  Enter edit  Esc cancel"
      case "edit": return "Enter replace from here  Esc cancel"
      case "sending": return "Replacing message…"
      default: return this.armTimer ? "Esc again to edit a message" : ""
    }
  }

  disarm(): void {
    if (!this.armTimer) return
    clearTimeout(this.armTimer)
    this.armTimer = undefined
    this.host.refresh()
  }

  escape(paired: boolean): void {
    if (!paired && !this.armTimer) {
      this.armTimer = setTimeout(() => this.disarm(), 650)
      this.host.refresh()
      return
    }
    this.disarm()
    const prompt = this.transcript.selectEditable("latest")
    if (!prompt) {
      this.host.status("No editable messages in view · PageUp for earlier history")
      return
    }
    this.state = { phase: "select", prompt }
    this.host.refresh()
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
    if (state.phase !== "sending" && (key.name === "escape" || (key.ctrl && key.name === "c"))) {
      this.close()
    } else if (state.phase === "select" && !key.ctrl && !key.meta) {
      if (key.name === "up" || key.name === "down") {
        const prompt = this.transcript.selectEditable(key.name === "up" ? -1 : 1)
        if (prompt) state.prompt = prompt
        else if (key.name === "up") void this.host.older().then(() => {
          if (this.state === state) state.prompt = this.transcript.selectEditable(-1) ?? state.prompt
        })
      } else if (key.name === "return" || key.name === "kpenter") {
        this.state = { phase: "edit", prompt: state.prompt, turnId: crypto.randomUUID() }
        this.host.setText(state.prompt.content)
        this.host.refresh()
      }
    } else if (state.phase === "edit") {
      // Route normal cursor movement, typing and Enter to the textarea, not chat shortcuts.
      return true
    }
    key.preventDefault()
    return true
  }

  async submit(text: string): Promise<void> {
    const state = this.state
    if (state?.phase !== "edit") return
    if (!this.host.available()) {
      this.host.status("Wait until the chat is ready to edit")
      return
    }
    if (!text.trim() && !state.prompt.hasMedia) return
    state.phase = "sending"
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
