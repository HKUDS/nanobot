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

function codePointWidth(code: number): number {
  if (
    code <= 0x1f
    || (code >= 0x7f && code <= 0x9f)
    || (code >= 0x0300 && code <= 0x036f)
    || (code >= 0x200b && code <= 0x200d)
    || (code >= 0xfe00 && code <= 0xfe0f)
    || code === 0xfeff
  ) return 0
  if (
    code >= 0x1100 && (
      code <= 0x115f
      || code === 0x2329 || code === 0x232a
      || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
      || (code >= 0xac00 && code <= 0xd7a3)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xfe10 && code <= 0xfe19)
      || (code >= 0xfe30 && code <= 0xfe6f)
      || (code >= 0xff00 && code <= 0xff60)
      || (code >= 0xffe0 && code <= 0xffe6)
      || (code >= 0x1f300 && code <= 0x1faff)
      || (code >= 0x20000 && code <= 0x3fffd)
    )
  ) return 2
  return 1
}

function stringWidth(text: string): number {
  let width = 0
  for (const ch of text) width += codePointWidth(ch.codePointAt(0) ?? 0)
  return width
}

function flatten(text: string): string {
  return text.replace(/[\r\n\t]+/gu, " ").replace(/\s{2,}/gu, " ").trim()
}

function previewText(text: string, maxWidth: number): string {
  const flat = flatten(text)
  const budget = Math.max(4, maxWidth)
  if (stringWidth(flat) <= budget) return flat
  let out = ""
  let used = 0
  for (const ch of flat) {
    const w = codePointWidth(ch.codePointAt(0) ?? 0)
    if (used + w > budget - 1) break
    out += ch
    used += w
  }
  return `${out.trimEnd()}…`
}

function compactTitle(prefix: string, suffix: string, maxWidth: number): string {
  const budget = Math.max(16, maxWidth)
  const suffixWidth = stringWidth(suffix)
  if (stringWidth(prefix) + suffixWidth <= budget) return `${prefix}${suffix}`
  return `${previewText(prefix, Math.max(8, budget - suffixWidth))}${suffix}`
}

function wrapLines(text: string, maxWidth: number): string[] {
  const width = Math.max(16, maxWidth)
  const lines: string[] = []
  for (const rawLine of text.replace(/\r\n?/gu, "\n").split("\n")) {
    const line = rawLine.replace(/\t/gu, "  ").trimEnd()
    if (!line) {
      if (lines.length && lines.at(-1) !== "") lines.push("")
      continue
    }
    const chars = Array.from(line)
    let buf: string[] = []
    let col = 0
    let lastSpaceIdx = -1
    let lastSpaceCol = 0

    const flush = (end: number) => {
      lines.push(buf.slice(0, end).join("").trimEnd())
      const rest = buf.slice(end).join("").trimStart()
      buf = Array.from(rest)
      col = 0
      lastSpaceIdx = -1
      lastSpaceCol = 0
      for (let i = 0; i < buf.length; i += 1) {
        const ch = buf[i]!
        if (ch === " ") {
          lastSpaceIdx = i
          lastSpaceCol = col
        }
        col += codePointWidth(ch.codePointAt(0) ?? 0)
      }
    }

    for (const ch of chars) {
      const w = codePointWidth(ch.codePointAt(0) ?? 0)
      if (col + w > width && buf.length > 0) {
        if (lastSpaceIdx >= 0 && lastSpaceCol > Math.floor(width / 3)) {
          flush(lastSpaceIdx)
        } else {
          flush(buf.length)
        }
      }
      if (ch === " ") {
        lastSpaceIdx = buf.length
        lastSpaceCol = col
      }
      buf.push(ch)
      col += w
    }
    if (buf.length > 0) lines.push(buf.join("").trimEnd())
  }
  while (lines.length && lines.at(-1) === "") lines.pop()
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
  if (action === "agents.answer") return "Sending reply…"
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

export class AgentMenu {
  readonly root: BoxRenderable
  private readonly picker: PickerMenu<Row>
  private back: () => void
  private inputMode: InputMode = "list"
  private placeholderText = "Filter agents and work"
  private input = ""
  private generation = 0
  private busy = false
  private currentRows: Row[] = []
  private cachedWork: AgentWorkTask[] | null = null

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
  private get contentWidth(): number { return Math.max(16, this.renderer.width - 7) }
  setTheme(theme: PickerMenuTheme): void { this.picker.setTheme(theme) }

  hide(): void {
    this.generation++
    this.busy = false
    this.back = this.options.onClose
    this.inputMode = "list"
    this.placeholderText = "Filter agents and work"
    this.input = ""
    this.currentRows = []
    this.cachedWork = null
    this.picker.hide()
  }

  open(agentId?: string, notice?: string): void {
    this.cachedWork = null
    this.show("Agents", [{ label: "Refresh agents", select: () => this.open(agentId) }])
    this.request<AgentDirectory>("agents.list", {}, (catalog) => {
      this.options.onDirectory?.(catalog)
      const agent = catalog.agents.find((item) => item.id === agentId)
      if (agent) this.profile(catalog, agent, notice)
      else this.directory(catalog, notice)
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
    } else if (!this.busy && !this.editing && (key.name === "pageup" || key.name === "pagedown")) {
      this.page(key.name === "pageup" ? -1 : 1)
    } else if (!this.busy && key.name !== "tab") return
    key.preventDefault()
  }

  private filteredRows(): Row[] {
    if (this.editing) return this.currentRows
    const words = this.input.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean)
    if (!words.length) return this.currentRows
    return this.currentRows.filter((row) => {
      const haystack = `${row.label} ${row.keywords || ""}`.toLocaleLowerCase()
      return words.every((word) => haystack.includes(word))
    })
  }

  private page(direction: -1 | 1): void {
    const current = this.picker.current()
    if (!current) return
    const matches = this.filteredRows()
    const index = matches.indexOf(current)
    if (index < 0 || matches.length < 2) return
    const step = Math.max(1, this.limit - 1)
    const target = direction < 0
      ? Math.max(0, index - step)
      : Math.min(matches.length - 1, index + step)
    const count = Math.abs(target - index)
    for (let i = 0; i < count; i += 1) this.picker.move(direction)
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
    this.currentRows = rows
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

  private workCounts(catalog: AgentDirectory, agent?: AgentProfile): {
    waiting: number
    active: number
    total: number
    live: boolean
  } {
    if (this.cachedWork) {
      const tasks = agent ? this.cachedWork.filter((task) => task.agent_id === agent.id) : this.cachedWork
      return {
        waiting: tasks.filter((task) => Boolean(task.question) || task.status === "waiting_user").length,
        active: tasks.filter((task) => task.status === "active").length,
        total: tasks.length,
        live: true,
      }
    }
    const sessions = agent
      ? catalog.sessions.filter((session) => session.agent_id === agent.id)
      : catalog.sessions
    return {
      waiting: sessions.filter((session) => session.status === "waiting_user").length,
      active: sessions.filter((session) => session.status === "active").length,
      total: 0,
      live: false,
    }
  }

  private workEntryRow(catalog: AgentDirectory, agent?: AgentProfile): Row {
    const { waiting, active, total, live } = this.workCounts(catalog, agent)
    const compact = this.renderer.width < 48
    let detail = ""
    if (waiting > 0) detail = compact ? `(${waiting} waiting)` : `(${waiting} awaiting reply)`
    else if (live && active > 0) detail = compact ? `(${active} active)` : `(${active} active · ${total} total)`
    else if (live && total > 0) detail = `(${total} ${total === 1 ? "task" : "tasks"})`
    else if (this.renderer.width >= 56) detail = "Reply to questions, view reports"
    return {
      label: detail ? `Work & questions  ${detail}` : "Work & questions",
      keywords: "tasks pending questions answers artifacts reports delegated waiting_user",
      select: () => this.openWork(catalog, agent),
    }
  }

  private directory(catalog: AgentDirectory, notice?: string): void {
    const orderedAgents = sortAgents(catalog.agents, catalog.default_id)
    const orderedSessions = sortSessions(catalog.sessions)
    const names = new Map(catalog.agents.map((agent) => [agent.id, agent.name]))
    const { waiting } = this.workCounts(catalog)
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
          this.save({ name: this.input.trim() }, "Agent created")
        },
      }], {
        back: () => this.directory(catalog),
        input: "",
        placeholder: "Agent name (no spaces, @, or [ ])",
      }),
    })
    rows.push(this.workEntryRow(catalog))
    for (const session of orderedSessions) {
      rows.push(this.workRow(session, names.get(session.agent_id) ?? "", true))
    }
    rows.push({
      label: "Refresh",
      keywords: "reload agents",
      select: () => this.open(),
    })
    const title = waiting > 0
      ? (this.renderer.width < 44 ? `Agents · ${waiting} waiting` : `Agents · ${waiting} awaiting reply`)
      : `Agents · Chats (${orderedSessions.length})`
    this.show(title, rows, { notice })
  }

  private profile(catalog: AgentDirectory, agent: AgentProfile, notice?: string): void {
    const sessions = sortSessions(catalog.sessions.filter((item) => item.agent_id === agent.id))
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
    rows.push(this.workEntryRow(catalog, agent))
    if (agent.id !== "default") {
      rows.push({ label: "Manage agent", select: () => this.manage(agent, back) })
    }
    if (!agent.archived && agent.id !== catalog.default_id) {
      rows.push({
        label: "Set as default",
        select: () => this.request(
          "agents.default",
          { agent_id: agent.id },
          () => this.open(undefined, `${agent.name} set as default`),
        ),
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
          this.open(agent.id, "Work stopped")
        },
      )
      rows.push({ label, select: () => this.confirm(label, back, stop) })
    }
    rows.push({
      label: "Refresh",
      keywords: "reload",
      select: () => this.open(agent.id),
    })
    this.show(agent.name, rows, { back: () => this.directory(catalog), notice })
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
        ], { back, notice })
        return
      }
      this.cachedWork = raw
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
    const compact = this.renderer.width < 48
    const rows: Row[] = tasks.length
      ? tasks.map((task) => {
          const badge = task.question ? "[question]" : `[${statusLabel(task.status)}]`
          const doneSteps = task.steps.filter((step) => step.status === "done").length
          const meta = task.question
            ? previewText(task.question.text, Math.max(16, this.contentWidth - 24))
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
      ? pendingCount > 0
        ? compactTitle(agent.name, compact ? ` · ${pendingCount} waiting` : ` · ${pendingCount} awaiting reply`, this.renderer.width - 6)
        : compactTitle(agent.name, ` · Work (${tasks.length})`, this.renderer.width - 6)
      : pendingCount > 0
        ? (compact ? `Work · ${pendingCount} waiting` : `Work · ${pendingCount} awaiting reply`)
        : `Work & questions (${tasks.length})`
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
        () => this.openWork(catalog, agent, undefined, "Reply sent"),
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
        this.show(compactTitle("Answer · ", task.agent_name, this.renderer.width - 6), [
          { label: "Send reply", select: submitReply },
          ...questionLines.map((line) => ({ label: line || " ", select: submitReply })),
        ], {
          back: here,
          input: "",
          mode: "reply",
          placeholder: "Type your answer",
        })
      }
      if (question.options.length > 0) {
        const previewBudget = Math.max(12, this.contentWidth - 10)
        const needsReader = question.text.includes("\n") || stringWidth(flatten(question.text)) > previewBudget
        rows.push({
          label: `Question: ${previewText(question.text, previewBudget)}`,
          keywords: `question prompt ${question.text}`,
          select: needsReader
            ? () => this.readText(compactTitle("Question · ", task.agent_name, this.renderer.width - 6), question.text, here)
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
        const previewBudget = Math.max(12, this.contentWidth - 17)
        rows.push({
          label: `Answer question: ${previewText(question.text, previewBudget)}`,
          keywords: `reply answer write ${question.text}`,
          select: openCustomReply,
        })
      }
    }

    if (task.result.trim()) {
      rows.push({
        label: `Result: ${previewText(task.result, Math.max(12, this.contentWidth - 8))}`,
        keywords: "output summary read",
        select: () => this.readText(compactTitle(task.title, " · Result", this.renderer.width - 6), task.result, here),
      })
    }

    if (task.steps.length > 0) {
      const done = task.steps.filter((step) => step.status === "done").length
      rows.push({
        label: `Progress (${done}/${task.steps.length} steps)`,
        keywords: "steps status",
        select: () => this.show(compactTitle(task.title, " · Progress", this.renderer.width - 6), [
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
        keywords: `saved file result report ${artifact.artifact_id}`,
        select: () => this.request<{ content?: string }>(
          "agents.artifact",
          { task_id: task.task_id, artifact_id: artifact.artifact_id },
          (result) => this.readText(
            compactTitle(`${task.agent_name} · `, artifact.title, this.renderer.width - 6),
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
          this.show(compactTitle("Follow-up · ", task.agent_name, this.renderer.width - 6), [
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
            this.openWork(catalog, agent, undefined, "Work stopped")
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

    const title = compactTitle(
      `${task.agent_name} · ${task.title}`,
      ` [${statusLabel(task.status)}]`,
      this.renderer.width - 6,
    )
    this.show(title, rows, {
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
    const placeholder = this.renderer.width >= 48
      ? "Filter lines · ↑↓/PgUp/PgDn scroll"
      : "Filter lines · ↑↓ scroll"
    this.show(title, rows, { back, placeholder })
  }

  private save(agent: Partial<AgentProfile>, notice = "Saved"): void {
    this.request<{ agent: AgentProfile }>("agents.save", { agent }, (result) => this.open(result.agent.id, notice))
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
              this.save({ id, name: this.input.trim() }, "Name updated")
              return
            }
            const next = list ? this.input.split("\n").map((item) => item.trim()).filter(Boolean) : this.input
            this.save({ id, [field]: next }, `${label} saved`)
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
    for (const [field, rowLabel, confirmLabel, doneNotice] of [
      [
        "allow_remote",
        agent.allow_remote ? "IM access: On  (Disable IM access)" : "IM access: Off  (Enable IM access)",
        agent.allow_remote ? "Disable IM access" : "Enable IM access",
        agent.allow_remote ? "IM access disabled" : "IM access enabled",
      ],
      [
        "share_user",
        agent.share_user ? "User profile: On  (Stop sharing user profile)" : "User profile: Off  (Share user profile)",
        agent.share_user ? "Stop sharing user profile" : "Share user profile",
        agent.share_user ? "User profile hidden" : "User profile shared",
      ],
      [
        "archived",
        agent.archived ? "Status: Archived  (Restore agent)" : "Status: Active  (Archive agent)",
        agent.archived ? "Restore agent" : "Archive agent",
        agent.archived ? "Agent restored" : "Agent archived",
      ],
    ] as const) {
      rows.push({
        label: rowLabel,
        select: () => this.confirm(
          `${confirmLabel} · ${name}`,
          cancel,
          () => this.save({ id, [field]: !agent[field] }, doneNotice),
        ),
      })
    }
    this.show(`Manage ${name}`, rows, { back, placeholder: "Filter settings" })
  }
}
