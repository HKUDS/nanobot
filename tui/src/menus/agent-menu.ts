import type { BoxRenderable, CliRenderer, KeyEvent } from "@opentui/core"

import type {
  AgentDirectory,
  AgentProfile,
  AgentSession,
  AgentWorkTask,
} from "../../../packages/client-events/agents"
import type { FooterMode } from "../views/footer-hints"
import { PickerMenu, type PickerMenuTheme } from "./picker-menu"

interface AgentMenuOptions {
  requestMutation<T>(action: string, payload: Record<string, unknown>): Promise<T>
  setInput(text: string): void
  onDirectory?(catalog: AgentDirectory): void
  onSession(chatId: string, name?: string): void
  onClose(): void
}

interface Row {
  label: string
  keywords?: string
  select: () => void
}

type InputMode = "list" | "edit" | "reply"

interface ShowOptions {
  back?: () => void
  input?: string
  mode?: InputMode
  placeholder?: string
  notice?: string
}

const fields = [
  ["name", "Name"], ["description", "Description"], ["instructions", "Instructions"],
  ["workspace", "Workspace"], ["model_preset", "Model preset"],
  ["disabled_tools", "Disabled tools"], ["disabled_skills", "Disabled skills"],
] as const

const STATUS_RANK: Record<AgentSession["status"], number> = {
  waiting_user: 0,
  active: 1,
  blocked: 2,
  failed: 3,
  idle: 4,
  completed: 5,
  cancelled: 6,
}

const WEBSOCKET_CHAT_ID = /^websocket:([A-Za-z0-9_:-]{1,64})$/u

function websocketChatId(key: string): string | null {
  return WEBSOCKET_CHAT_ID.exec(key)?.[1] ?? null
}

function flatten(text: string): string {
  return text.replace(/[\r\n\t]+/gu, " ").replace(/\s{2,}/gu, " ").trim()
}

function previewText(text: string, maxLength: number): string {
  const flat = flatten(text)
  if (flat.length <= maxLength) return flat
  return `${flat.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

function wrapLines(text: string, maxWidth: number): string[] {
  const width = Math.max(16, maxWidth)
  const lines: string[] = []
  for (const rawLine of text.replace(/\r\n?/gu, "\n").split("\n")) {
    const line = rawLine.replace(/\t/gu, "  ").trimEnd()
    if (!line) {
      lines.push("")
      continue
    }
    let remaining = line
    while (remaining.length > width) {
      const slice = remaining.slice(0, width + 1)
      const breakAt = slice.lastIndexOf(" ")
      if (breakAt > Math.floor(width / 3)) {
        lines.push(remaining.slice(0, breakAt).trimEnd())
        remaining = remaining.slice(breakAt + 1).trimStart()
      } else {
        lines.push(remaining.slice(0, width))
        remaining = remaining.slice(width)
      }
    }
    if (remaining) lines.push(remaining)
  }
  return lines
}

function statusLabel(status: AgentSession["status"]): string {
  return status === "waiting_user" ? "awaiting reply" : status
}

function statusKeywords(status: AgentSession["status"]): string {
  return status === "waiting_user" ? "waiting_user awaiting reply question" : status
}

function timestamp(value: string): number {
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? 0 : parsed
}

function sortAgents(agents: readonly AgentProfile[], defaultId: string): AgentProfile[] {
  return [...agents].sort((left, right) => {
    const leftArchived = Number(left.archived)
    const rightArchived = Number(right.archived)
    if (leftArchived !== rightArchived) return leftArchived - rightArchived
    const leftDefault = Number(!left.archived && left.id === defaultId)
    const rightDefault = Number(!right.archived && right.id === defaultId)
    if (leftDefault !== rightDefault) return rightDefault - leftDefault
    return left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
  })
}

function sortSessions(sessions: readonly AgentSession[]): AgentSession[] {
  return [...sessions].sort((left, right) => (
    STATUS_RANK[left.status] - STATUS_RANK[right.status]
    || timestamp(right.updated_at) - timestamp(left.updated_at)
    || left.title.localeCompare(right.title)
  ))
}

function sortWorkTasks(tasks: readonly AgentWorkTask[]): AgentWorkTask[] {
  const rank = (task: AgentWorkTask): number => (
    task.question ? 0 : STATUS_RANK[task.status]
  )
  return [...tasks].sort((left, right) => (
    rank(left) - rank(right)
    || timestamp(right.updated_at) - timestamp(left.updated_at)
    || left.title.localeCompare(right.title)
  ))
}

export function validateAgentName(raw: string): string | null {
  const name = raw.trim()
  if (!name) return "Enter an agent name"
  if (name.length > 64) return "Name must be 64 characters or fewer"
  if (/[\s@[\]\p{Cc}]/u.test(name)) return "Invalid name: no spaces, @, or [ ]"
  return null
}

function loadingHint(action: string): string {
  if (action === "agents.list") return "Loading agents…"
  if (action === "agents.work") return "Loading work…"
  if (action === "agents.artifact") return "Loading artifact…"
  if (action === "agents.answer") return "Sending answer…"
  if (action === "agents.followup") return "Sending follow-up…"
  if (action === "agents.cancel" || action === "agents.stop") return "Stopping…"
  return "Working…"
}

function workLabel(session: AgentSession, name = ""): string {
  return [
    `[${statusLabel(session.status)}]`, name, session.agent_home ? "Home" : "", session.title || session.session_key,
    session.agent_ref, session.delegated_from ? `from ${session.delegated_from}` : "",
  ].filter(Boolean).join("  ")
}

function workEntryLabel(waitingCount: number): string {
  return waitingCount > 0
    ? `Work & questions  (${waitingCount} awaiting reply)`
    : "Work & questions"
}

export class AgentMenu {
  readonly root: BoxRenderable
  private readonly picker: PickerMenu<Row>
  private back: () => void
  private inputMode: InputMode = "list"
  private placeholderText = "Filter agents and work"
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
  get editing(): boolean { return this.inputMode !== "list" }
  get footerMode(): FooterMode {
    return this.inputMode === "reply" ? "agent-reply" : this.inputMode === "edit" ? "agent-edit" : "agent"
  }
  get placeholder(): string { return this.placeholderText }
  private get limit(): number { return this.renderer.height >= 20 ? 8 : 4 }
  private get contentWidth(): number { return Math.max(24, this.renderer.width - 8) }
  setTheme(theme: PickerMenuTheme): void { this.picker.setTheme(theme) }

  hide(): void {
    this.generation++
    this.busy = false
    this.back = this.options.onClose
    this.inputMode = "list"
    this.placeholderText = "Filter agents and work"
    this.input = ""
    this.picker.hide()
  }

  open(agentId?: string): void {
    this.show("Agents", [{ label: "Refresh agents", select: () => this.open(agentId) }])
    this.request<AgentDirectory>("agents.list", {}, (catalog) => {
      this.options.onDirectory?.(catalog)
      const agent = catalog.agents.find((item) => item.id === agentId)
      if (agent) this.profile(catalog, agent)
      else this.directory(catalog)
    })
  }

  update(input: string): void {
    const changed = input !== this.input
    this.input = input
    if (changed && !this.busy && this.root.bottomTitle) this.root.bottomTitle = undefined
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

  private show(title: string, rows: Row[], options: ShowOptions = {}): void {
    const {
      back = this.options.onClose,
      input,
      mode = input !== undefined ? "edit" : "list",
      placeholder,
      notice,
    } = options
    this.back = back
    this.inputMode = mode
    this.placeholderText = placeholder ?? (
      mode === "reply" ? "Type your reply" : mode === "edit" ? "Enter a value" : "Filter agents and work"
    )
    this.input = input ?? ""
    this.root.title = ` ${title} `
    this.root.bottomTitle = notice ? ` ${notice} ` : undefined
    this.picker.hide()
    this.picker.show(rows, "", this.limit)
    this.options.setInput(this.input)
  }

  private request<T>(action: string, payload: Record<string, unknown>, done: (data: T) => void): void {
    const generation = ++this.generation
    this.busy = true
    this.root.bottomTitle = ` ${loadingHint(action)} `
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

  private attach(key: string, name?: string): void {
    const chatId = websocketChatId(key)
    if (chatId) this.options.onSession(chatId, name)
    else this.root.bottomTitle = " Invalid agent session "
  }

  private workRow(session: AgentSession, name: string, showName = false): Row {
    return {
      label: workLabel(session, showName ? name : ""),
      keywords: `${session.session_key} ${statusKeywords(session.status)}`,
      select: () => this.attach(session.session_key, name),
    }
  }

  private directory(catalog: AgentDirectory): void {
    const orderedAgents = sortAgents(catalog.agents, catalog.default_id)
    const orderedSessions = sortSessions(catalog.sessions)
    const names = new Map(catalog.agents.map((agent) => [agent.id, agent.name]))
    const waitingCount = orderedSessions.filter((session) => session.status === "waiting_user").length
    const rows: Row[] = orderedAgents.map((agent) => ({
      label: [agent.name, agent.id === catalog.default_id ? "(default)" : "",
        agent.archived ? "(archived)" : "", agent.description].filter(Boolean).join("  "),
      ...(agent.archived ? { keywords: "archived" } : {}),
      select: () => this.profile(catalog, agent),
    }))
    rows.push({
      label: "+ Create agent",
      keywords: "new add create",
      select: () => this.show("Create agent", [{
        label: "Enter a name (no spaces, @, or [ ])",
        select: () => {
          const error = validateAgentName(this.input)
          if (error) {
            this.root.bottomTitle = ` ${error} `
            return
          }
          this.save({ name: this.input.trim() })
        },
      }], {
        back: () => this.directory(catalog),
        input: "",
        placeholder: "Agent name (no spaces, @, or [ ])",
      }),
    })
    rows.push({
      label: workEntryLabel(waitingCount),
      keywords: "tasks pending questions answers artifacts delegated waiting_user",
      select: () => this.openWork(catalog),
    })
    for (const session of orderedSessions) {
      rows.push(this.workRow(session, names.get(session.agent_id) ?? "", true))
    }
    rows.push({
      label: "Refresh",
      keywords: "reload agents",
      select: () => this.open(),
    })
    const title = waitingCount > 0
      ? `Agents · ${waitingCount} awaiting reply`
      : `Agents · Chats (${orderedSessions.length})`
    this.show(title, rows)
  }

  private profile(catalog: AgentDirectory, agent: AgentProfile): void {
    const sessions = sortSessions(catalog.sessions.filter((item) => item.agent_id === agent.id))
    const waitingCount = sessions.filter((item) => item.status === "waiting_user").length
    const rows: Row[] = []
    const back = () => this.profile(catalog, agent)
    if (!agent.archived) {
      const open = (mode: "home" | "new") => this.request<{ session_key: string }>(
        "agents.open", { agent_id: agent.id, mode }, (result) => this.attach(result.session_key, agent.name),
      )
      const home = sessions.find((item) => item.agent_home)
      rows.push(
        { label: `Open home chat${home ? `  [${statusLabel(home.status)}]` : ""}`, select: () => open("home") },
        { label: "New chat", select: () => open("new") },
      )
    }
    rows.push({
      label: workEntryLabel(waitingCount),
      keywords: "tasks pending questions answers artifacts delegated waiting_user",
      select: () => this.openWork(catalog, agent),
    })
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
    rows.push({
      label: "Refresh",
      keywords: "reload",
      select: () => this.open(agent.id),
    })
    this.show(agent.name, rows, { back: () => this.directory(catalog) })
  }

  private openWork(catalog: AgentDirectory, agent?: AgentProfile, focusTaskId?: string, notice?: string): void {
    const back = agent ? () => this.profile(catalog, agent) : () => this.directory(catalog)
    const title = agent ? `${agent.name} · Work` : "Work & questions"
    this.show(title, [
      { label: "Refresh", keywords: "reload", select: () => this.openWork(catalog, agent, focusTaskId) },
    ], { back })
    this.request<{ tasks?: unknown }>("agents.work", {}, (result) => {
      const raw = result && Array.isArray(result.tasks) ? result.tasks as AgentWorkTask[] : null
      if (!raw) {
        this.show(title, [
          { label: "Delegated work is unavailable on this gateway", select: back },
          { label: "Refresh", keywords: "reload", select: () => this.openWork(catalog, agent, focusTaskId) },
        ], { back })
        return
      }
      const filtered = agent ? raw.filter((item) => item.agent_id === agent.id) : raw
      const tasks = sortWorkTasks(filtered)
      const focused = focusTaskId ? tasks.find((item) => item.task_id === focusTaskId) : undefined
      if (focused) this.taskDetail(catalog, focused, agent, tasks, notice)
      else this.workList(catalog, tasks, agent, notice)
    })
  }

  private workList(catalog: AgentDirectory, tasks: AgentWorkTask[], agent?: AgentProfile, notice?: string): void {
    const back = agent ? () => this.profile(catalog, agent) : () => this.directory(catalog)
    const pendingCount = tasks.filter((task) => Boolean(task.question) || task.status === "waiting_user").length
    const rows: Row[] = tasks.length
      ? tasks.map((task) => {
          const badge = task.question ? "[question]" : `[${statusLabel(task.status)}]`
          const doneSteps = task.steps.filter((step) => step.status === "done").length
          const meta = task.question
            ? previewText(task.question.text, 56)
            : [
                task.steps.length ? `${doneSteps}/${task.steps.length} steps` : "",
                task.artifacts.length
                  ? `${task.artifacts.length} artifact${task.artifacts.length === 1 ? "" : "s"}`
                  : "",
              ].filter(Boolean).join(" · ")
          return {
            label: [badge, agent ? "" : task.agent_name, task.title, meta].filter(Boolean).join("  "),
            keywords: [
              task.task_id,
              task.agent_name,
              statusKeywords(task.status),
              task.question ? `question answer ${task.question.text}` : "",
              ...task.artifacts.map((artifact) => artifact.title),
            ].filter(Boolean).join(" "),
            select: () => this.taskDetail(catalog, task, agent, tasks),
          }
        })
      : [{ label: "No delegated work yet", select: () => this.openWork(catalog, agent) }]
    rows.push({
      label: "Refresh",
      keywords: "reload work",
      select: () => this.openWork(catalog, agent),
    })
    const title = agent
      ? pendingCount > 0 ? `${agent.name} · ${pendingCount} awaiting reply` : `${agent.name} · Work (${tasks.length})`
      : pendingCount > 0 ? `Work · ${pendingCount} awaiting reply` : `Work & questions (${tasks.length})`
    this.show(title, rows, { back, notice, placeholder: "Filter work and questions" })
  }

  private taskDetail(
    catalog: AgentDirectory,
    task: AgentWorkTask,
    agent: AgentProfile | undefined,
    tasks: AgentWorkTask[],
    notice?: string,
  ): void {
    const back = () => this.workList(catalog, tasks, agent)
    const here = () => this.taskDetail(catalog, task, agent, tasks)
    const rows: Row[] = []

    if (task.question) {
      const question = task.question
      const sendAnswer = (reply: string) => this.request<{ ok?: boolean }>(
        "agents.answer",
        { task_id: task.task_id, question_id: question.id, reply },
        () => this.openWork(catalog, agent, undefined, "Answer sent"),
      )
      const openCustomReply = () => {
        const submitReply = () => {
          const reply = this.input.trim()
          if (!reply) {
            this.root.bottomTitle = " Enter a reply "
            return
          }
          sendAnswer(reply)
        }
        const questionLines = wrapLines(question.text, this.contentWidth).slice(0, Math.max(1, this.limit - 1))
        this.show(`Answer · ${task.agent_name}`, [
          { label: "Send answer", select: submitReply },
          ...questionLines.map((line) => ({ label: line || " ", select: submitReply })),
        ], {
          back: here,
          input: "",
          mode: "reply",
          placeholder: "Type your answer",
        })
      }
      if (question.options.length > 0) {
        const needsReader = question.text.includes("\n") || question.text.length > this.contentWidth - 12
        rows.push({
          label: `Question: ${previewText(question.text, Math.max(24, this.contentWidth - 12))}`,
          keywords: `question prompt ${question.text}`,
          select: needsReader
            ? () => this.readText(`Question · ${task.agent_name}`, question.text, here)
            : openCustomReply,
        })
        question.options.forEach((option, index) => {
          const choice = `#${index + 1}`
          rows.push({
            label: `Reply ${choice}: ${flatten(option)}`,
            keywords: `answer option ${choice}`,
            select: () => sendAnswer(choice),
          })
        })
        rows.push({
          label: "Reply with custom answer",
          keywords: "answer custom write",
          select: openCustomReply,
        })
      } else {
        rows.push({
          label: `Answer question: ${previewText(question.text, Math.max(24, this.contentWidth - 18))}`,
          keywords: `reply answer write ${question.text}`,
          select: openCustomReply,
        })
      }
    }

    if (task.result.trim()) {
      rows.push({
        label: `Result: ${previewText(task.result, Math.max(24, this.contentWidth - 10))}`,
        keywords: "output summary read",
        select: () => this.readText(`${task.title} · Result`, task.result, here),
      })
    }

    if (task.steps.length > 0) {
      const done = task.steps.filter((step) => step.status === "done").length
      rows.push({
        label: `Progress (${done}/${task.steps.length} steps)`,
        keywords: "steps status",
        select: () => this.show(`${task.title} · Progress`, [
          ...task.steps.map((step) => ({
            label: `[${step.status}]  ${flatten(step.text)}`,
            select: () => {},
          })),
          { label: "← Back", keywords: "back", select: here },
        ], { back: here, placeholder: "Filter steps" }),
      })
    }

    for (const artifact of task.artifacts) {
      rows.push({
        label: `Artifact: ${artifact.title}`,
        keywords: `saved file result ${artifact.artifact_id}`,
        select: () => this.request<{ content?: string }>(
          "agents.artifact",
          { task_id: task.task_id, artifact_id: artifact.artifact_id },
          (result) => this.readText(
            `${task.agent_name} · ${artifact.title}`,
            typeof result?.content === "string" ? result.content : "",
            here,
          ),
        ),
      })
    }

    if (!task.question && task.status !== "waiting_user") {
      rows.push({
        label: "Send follow-up",
        keywords: "continue message reply",
        select: () => {
          const submitFollowUp = () => {
            const text = this.input.trim()
            if (!text) {
              this.root.bottomTitle = " Enter a follow-up message "
              return
            }
            if (text.startsWith("/")) {
              this.root.bottomTitle = " Follow-up cannot start with / "
              return
            }
            this.request<{ ok?: boolean }>(
              "agents.followup",
              { task_id: task.task_id, run_id: task.run_id, text },
              () => this.openWork(catalog, agent, undefined, "Follow-up sent"),
            )
          }
          this.show(`Follow-up · ${task.agent_name}`, [
            { label: `Send follow-up to ${task.title}`, select: submitFollowUp },
          ], {
            back: here,
            input: "",
            mode: "reply",
            placeholder: "Type a follow-up message",
          })
        },
      })
    }

    if (task.status === "active" || task.status === "waiting_user") {
      const cancelLabel = `Cancel task · ${task.title}`
      rows.push({
        label: "Cancel task",
        keywords: "stop abort",
        select: () => this.confirm(cancelLabel, here, () => this.request<{ stopped: boolean }>(
          "agents.cancel",
          { task_id: task.task_id, run_id: task.run_id },
          (result) => {
            if (!result.stopped) throw new Error("Work was not stopped")
            this.openWork(catalog, agent, undefined, "Task cancelled")
          },
        )),
      })
    }

    if (websocketChatId(task.session_key)) {
      rows.push({
        label: "Open work chat",
        keywords: `session ${task.session_key}`,
        select: () => this.attach(task.session_key, task.agent_name),
      })
    }
    if (websocketChatId(task.source_key) && task.source_key !== task.session_key) {
      rows.push({
        label: "Open source chat",
        keywords: `origin ${task.source_key}`,
        select: () => this.attach(task.source_key),
      })
    }
    rows.push({
      label: "Refresh",
      keywords: "reload",
      select: () => this.openWork(catalog, agent, task.task_id),
    })

    this.show(`${task.agent_name} · ${task.title} [${statusLabel(task.status)}]`, rows, {
      back,
      notice,
      placeholder: "Filter actions",
    })
  }

  private readText(title: string, content: string, back: () => void): void {
    const trimmed = content.trim()
    const lines = trimmed ? wrapLines(content, this.contentWidth) : ["(Empty)"]
    const rows: Row[] = [
      ...lines.map((line) => ({ label: line || " ", select: () => {} })),
      { label: "← Back", keywords: "back close", select: back },
    ]
    this.show(title, rows, { back, placeholder: "Filter lines or use ↑↓ to scroll" })
  }

  private save(agent: Partial<AgentProfile>): void {
    this.request<{ agent: AgentProfile }>("agents.save", { agent }, (result) => this.open(result.agent.id))
  }

  private confirm(label: string, back: () => void, select: () => void): void {
    this.show("Confirm", [{ label, select }, { label: "Cancel", select: back }], { back })
  }

  private manage(agent: AgentProfile, back: () => void): void {
    const { id, name } = agent
    const cancel = () => this.manage(agent, back)
    const rows: Row[] = fields.map(([field, label]) => {
      const value = agent[field]
      const list = Array.isArray(value)
      const input = list ? value.join("\n") : value || ""
      const summary = field === "instructions"
        ? (typeof value === "string" && value ? previewText(value, 36) : "(empty)")
        : list
          ? (value.length ? value.join(", ") : "(none)")
          : (value || (field === "workspace" || field === "model_preset" ? "(default)" : "(empty)"))
      return {
        label: `${label}  ${summary}`,
        keywords: input,
        select: () => this.show(`${name} · ${label}`, [{
          label: field === "name"
            ? "Save name (no spaces, @, or [ ])"
            : list ? "One per line · Ctrl+J for newline" : `Save ${label.toLowerCase()}`,
          select: () => {
            if (field === "name") {
              const error = validateAgentName(this.input)
              if (error) {
                this.root.bottomTitle = ` ${error} `
                return
              }
              this.save({ id, name: this.input.trim() })
              return
            }
            const next = list ? this.input.split("\n").map((item) => item.trim()).filter(Boolean) : this.input
            this.save({ id, [field]: next })
          },
        }], {
          back: cancel,
          input,
          placeholder: field === "name"
            ? "Agent name (no spaces, @, or [ ])"
            : list ? "One per line · Ctrl+J for newline" : `Enter ${label.toLowerCase()}`,
        }),
      }
    })
    for (const [field, rowLabel, confirmLabel] of [
      [
        "allow_remote",
        agent.allow_remote ? "IM access: On  (Disable IM access)" : "IM access: Off  (Enable IM access)",
        agent.allow_remote ? "Disable IM access" : "Enable IM access",
      ],
      [
        "share_user",
        agent.share_user ? "User profile: On  (Stop sharing user profile)" : "User profile: Off  (Share user profile)",
        agent.share_user ? "Stop sharing user profile" : "Share user profile",
      ],
      [
        "archived",
        agent.archived ? "Status: Archived  (Restore agent)" : "Status: Active  (Archive agent)",
        agent.archived ? "Restore agent" : "Archive agent",
      ],
    ] as const) {
      rows.push({
        label: rowLabel,
        select: () => this.confirm(`${confirmLabel} · ${name}`, cancel, () => this.save({ id, [field]: !agent[field] })),
      })
    }
    this.show(`Manage ${name}`, rows, { back, placeholder: "Filter settings" })
  }
}
