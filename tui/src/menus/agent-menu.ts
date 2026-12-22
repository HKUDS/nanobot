import type { BoxRenderable, CliRenderer, KeyEvent } from "@opentui/core"

import type { AgentDirectory, AgentProfile, AgentSession } from "../client"
import { PickerMenu, type PickerMenuTheme } from "./picker-menu"

interface AgentMenuOptions {
  requestMutation<T>(action: string, payload: Record<string, unknown>): Promise<T>
  setInput(text: string): void
  onSession(chatId: string, name: string): void
  onClose(): void
}

interface Row {
  label: string
  keywords?: string
  select: () => void
}

const fields = [
  ["name", "Name"], ["description", "Description"], ["instructions", "Instructions"],
  ["workspace", "Workspace"], ["model_preset", "Model preset"],
  ["disabled_tools", "Disabled tools"], ["disabled_skills", "Disabled skills"],
] as const

function workLabel(session: AgentSession, name = ""): string {
  return [
    `[${session.status}]`, name, session.agent_home ? "Home" : "", session.title || session.session_key,
    session.agent_ref, session.delegated_from ? `from ${session.delegated_from}` : "",
  ].filter(Boolean).join("  ")
}

export class AgentMenu {
  readonly root: BoxRenderable
  private readonly picker: PickerMenu<Row>
  private back: () => void
  private editingField = false
  private input = ""
  private generation = 0
  private busy = false

  constructor(
    private readonly renderer: CliRenderer,
    theme: PickerMenuTheme,
    private readonly options: AgentMenuOptions,
  ) {
    this.back = options.onClose
    this.picker = new PickerMenu(renderer, theme, {
      id: "nanobot-tui-agent-menu",
      searchText: (row) => `${row.label} ${row.keywords || ""}`,
      render: (row) => row.label.replace(/[\r\n\t]+/gu, " "),
      onSelect: () => this.choose(),
    })
    this.root = this.picker.root
  }

  get visible(): boolean { return this.picker.visible }
  get editing(): boolean { return this.editingField }
  private get limit(): number { return this.renderer.height >= 20 ? 8 : 4 }
  setTheme(theme: PickerMenuTheme): void { this.picker.setTheme(theme) }

  hide(): void {
    this.generation++
    this.busy = false
    this.back = this.options.onClose
    this.editingField = false
    this.input = ""
    this.picker.hide()
  }

  open(agentId?: string): void {
    this.show("Agents", [{ label: "Refresh agents", select: () => this.open() }])
    this.request<AgentDirectory>("agents.list", {}, (catalog) => {
      const agent = catalog.agents.find((item) => item.id === agentId)
      if (agent) this.profile(catalog, agent)
      else this.directory(catalog)
    })
  }

  update(input: string): void {
    this.input = input
    this.picker.update(this.editing ? "" : input, this.limit)
  }

  choose(): void {
    if (!this.busy) this.picker.current()?.select()
  }

  handleKey(key: KeyEvent): void {
    if (key.name === "escape") {
      if (this.busy) this.options.onClose()
      else this.back()
    } else if (key.ctrl && key.name === "c") {
      this.options.onClose()
    } else if (!this.busy && !this.editing && (key.name === "up" || key.name === "down")) {
      this.picker.move(key.name === "up" ? -1 : 1)
    } else if (!this.busy && key.name !== "tab") return
    key.preventDefault()
  }

  private show(title: string, rows: Row[], back = this.options.onClose, input?: string): void {
    this.back = back
    this.editingField = input !== undefined
    this.input = input ?? ""
    this.root.title = ` ${title} `
    this.root.bottomTitle = undefined
    this.picker.hide()
    this.picker.show(rows, "", this.limit)
    this.options.setInput(this.input)
  }

  private request<T>(action: string, payload: Record<string, unknown>, done: (data: T) => void): void {
    const generation = ++this.generation
    this.busy = true
    this.root.bottomTitle = action === "agents.list" ? " Loading agents… " : " Working… "
    void this.options.requestMutation<T>(action, payload).then((data) => {
      if (generation !== this.generation || this.root.isDestroyed) return
      this.busy = false
      this.root.bottomTitle = undefined
      done(data)
    }).catch((error: unknown) => {
      if (generation !== this.generation || this.root.isDestroyed) return
      this.busy = false
      this.root.bottomTitle = ` ${error instanceof Error ? error.message : String(error)} `
    })
  }

  private attach(key: string, name: string): void {
    const chatId = /^websocket:([A-Za-z0-9_:-]{1,64})$/u.exec(key)?.[1]
    if (chatId) this.options.onSession(chatId, name)
    else this.root.bottomTitle = " Invalid agent session "
  }

  private workRow(session: AgentSession, name: string, showName = false): Row {
    return {
      label: workLabel(session, showName ? name : ""), keywords: session.session_key,
      select: () => this.attach(session.session_key, name),
    }
  }

  private directory(catalog: AgentDirectory): void {
    const names = new Map(catalog.agents.map((agent) => [agent.id, agent.name]))
    const rows: Row[] = catalog.agents.map((agent) => ({
      label: [agent.name, agent.id === catalog.default_id ? "(default)" : "",
        agent.archived ? "(archived)" : "", agent.description].filter(Boolean).join("  "),
      select: () => this.profile(catalog, agent),
    }))
    rows.push({
      label: "+ Create agent",
      select: () => this.show("Create agent", [
        { label: "Enter a name", select: () => this.save({ name: this.input.trim() }) },
      ], () => this.directory(catalog), ""),
    })
    for (const session of catalog.sessions) {
      rows.push(this.workRow(session, names.get(session.agent_id) ?? "", true))
    }
    this.show(`Agents · Chats (${catalog.sessions.length})`, rows)
  }

  private profile(catalog: AgentDirectory, agent: AgentProfile): void {
    const sessions = catalog.sessions.filter((item) => item.agent_id === agent.id)
    const rows: Row[] = []
    const back = () => this.profile(catalog, agent)
    if (!agent.archived) {
      const open = (mode: "home" | "new") => this.request<{ session_key: string }>(
        "agents.open", { agent_id: agent.id, mode }, (result) => this.attach(result.session_key, agent.name),
      )
      const home = sessions.find((item) => item.agent_home)
      rows.push(
        { label: `Open home chat${home ? `  [${home.status}]` : ""}`, select: () => open("home") },
        { label: "New chat", select: () => open("new") },
      )
    }
    if (agent.id !== "default") {
      rows.push({ label: "Manage agent", select: () => this.manage(agent, back) })
    }
    if (!agent.archived && agent.id !== catalog.default_id) {
      rows.push({
        label: "Set as default",
        select: () => this.request("agents.default", { agent_id: agent.id }, () => this.open()),
      })
    }
    for (const session of sessions) {
      if (!session.agent_home || agent.archived) rows.push(this.workRow(session, agent.name))
    }
    for (const session of sessions) {
      if (session.status !== "active") continue
      const label = `Stop ${session.title}  ${session.agent_ref || session.session_key}`
      const stop = () => this.request<{ stopped: boolean }>(
        "agents.stop", { session_key: session.session_key }, (result) => {
          if (!result.stopped) throw new Error("Work was not stopped")
          this.open(agent.id)
        },
      )
      rows.push({ label, select: () => this.confirm(label, back, stop) })
    }
    this.show(agent.name, rows, () => this.directory(catalog))
  }

  private save(agent: Partial<AgentProfile>): void {
    this.request<{ agent: AgentProfile }>("agents.save", { agent }, (result) => this.open(result.agent.id))
  }

  private confirm(label: string, back: () => void, select: () => void): void {
    this.show("Confirm", [{ label, select }, { label: "Cancel", select: back }], back)
  }

  private manage(agent: AgentProfile, back: () => void): void {
    const { id, name } = agent
    const cancel = () => this.manage(agent, back)
    const rows: Row[] = fields.map(([field, label]) => {
      const value = agent[field]
      const list = Array.isArray(value)
      const input = list ? value.join("\n") : value || ""
      return {
        label: field === "instructions" ? label : `${label}  ${input}`,
        select: () => this.show(`${name} · ${label}`, [{
          label: list ? "One per line · Ctrl+J for newline" : `Save ${label.toLowerCase()}`,
          select: () => {
            const next = list ? this.input.split("\n").map((item) => item.trim()).filter(Boolean) : this.input
            this.save({ id, [field]: next })
          },
        }], cancel, input),
      }
    })
    for (const [field, label] of [
      ["allow_remote", agent.allow_remote ? "Disable IM access" : "Enable IM access"],
      ["share_user", agent.share_user ? "Stop sharing user profile" : "Share user profile"],
      ["archived", agent.archived ? "Restore agent" : "Archive agent"],
    ] as const) {
      rows.push({
        label,
        select: () => this.confirm(`${label} · ${name}`, cancel, () => this.save({ id, [field]: !agent[field] })),
      })
    }
    this.show(`Manage ${name}`, rows, back)
  }
}
