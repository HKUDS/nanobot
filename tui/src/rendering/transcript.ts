import { renderCommandResult } from "../../../packages/client-events/command-result"
import { terminalLocale } from "../platform/locale"
import { acceptsCompactionPhase } from "../../../packages/client-events/notifications"
import {
  BoxRenderable,
  CodeRenderable,
  MarkdownRenderable,
  RGBA,
  ScrollBoxRenderable,
  StyledText,
  SyntaxStyle,
  TextAttributes,
  TextRenderable,
  parseColor,
  type CliRenderer,
  type ColorInput,
  type TextChunk,
  type TreeSitterClient,
} from "@opentui/core"

import { editSourceId } from "../client"
import type {
  ContextCompaction,
  FileEditEvent,
  HistoryMessage,
  MediaAttachment,
  ToolProgressEvent,
} from "../client"
import { renderLatexAsUnicode } from "./latex"
import { TranscriptDiagrams } from "./mermaid/controller"
import type { DiagramInput } from "./mermaid/types"
import { hideScrollbars } from "./scrollbox"
import { mergeToolEvent, renderToolEvent } from "./tool-renderers"

export interface TranscriptTheme {
  text: ColorInput
  muted: ColorInput
  error: ColorInput
  user: ColorInput
  userBackground: ColorInput | null
  border: ColorInput
  syntax: SyntaxStyle
  diagramColors: DiagramInput["colors"]
}

export interface TranscriptHeader {
  workspace: string
  version: string
}

export interface TranscriptNavigation {
  awayFromBottom: boolean
  unseenOutput: boolean
}

interface Activity {
  text: TextRenderable
  lines: string[]
  expanded: boolean
}

// Only live updates need the raw tool payloads. Scrollback expands from lines.
interface ActivityBuilder {
  activity: Activity
  keys: Map<string, number>
  events: Map<string, ToolProgressEvent>
}

interface ActivityPreviewItem {
  text: string
  steps: number
  group?: string
}

const ACTIVITY_PREVIEW_LINES = 4
// OpenTUI renders at 30 FPS. Re-parsing the entire Markdown buffer for every
// provider token turns long answers into quadratic work without producing any
// additional visible frames. Paint the first token immediately, then coalesce
// subsequent deltas to the renderer cadence.
const STREAM_FLUSH_MS = 32
const CODE_RAIL_INDENT = 2

export interface UserMessageMedia {
  kind?: MediaAttachment["kind"]
  name?: string
}

export interface EditablePrompt {
  sourceId: string
  content: string
  hasMedia: boolean
}

interface UserRow {
  marker: TextRenderable
  renderable: TextRenderable
  content: string
  media: UserMessageMedia[]
  displayContent?: string
  editSourceId?: string
}

interface UserMessageProjection {
  imageLabels: string[]
  attachmentNames: string[]
}

function projectUserMessage(media: readonly UserMessageMedia[]): UserMessageProjection {
  const imageNames: Array<string | undefined> = []
  const attachmentNames: string[] = []
  for (const item of media) {
    // Outbound TUI media has no explicit kind because this path currently only
    // sends clipboard images. Gateway and history media carry the kind.
    if (item.kind === undefined || item.kind === "image") imageNames.push(item.name)
    else if (item.name) attachmentNames.push(item.name)
  }

  const used = new Set<number>()
  let next = 1
  const imageLabels = imageNames.map((name) => {
    const match = name?.match(/^clipboard-image-(\d+)\.[^.]+$/iu)
    const preferred = match ? Number(match[1]) : 0
    let index = Number.isSafeInteger(preferred) && preferred > 0 && !used.has(preferred)
      ? preferred
      : next
    while (used.has(index)) index += 1
    used.add(index)
    while (used.has(next)) next += 1
    return `[Image #${index}]`
  })
  return { imageLabels, attachmentNames }
}

export class Transcript {
  readonly root: ScrollBoxRenderable
  readonly diagrams: TranscriptDiagrams
  private readonly diagramStates = new WeakMap<MarkdownRenderable, { settled: boolean }>()
  private live: { row: BoxRenderable; markdown: MarkdownRenderable; content: string } | null = null
  private activity: ActivityBuilder | null = null
  private readonly styledText: Array<{
    renderable: TextRenderable
    tone: "text" | "muted" | "error" | "user"
  }> = []
  private readonly markdown = new Set<MarkdownRenderable>()
  private readonly activities = new Set<Activity>()
  private readonly compactions = new Map<string, {
    phase: ContextCompaction["phase"]
    text: TextRenderable
  }>()
  private readonly frames = new Set<BoxRenderable>()
  private readonly userRows = new Map<BoxRenderable, UserRow>()
  private readonly userTurns = new Map<string, UserRow>()
  private editSelection: UserRow | null = null
  private readonly failedTurnIds = new Set<string>()
  private wrote = false
  private nextId = 0
  private navigation: TranscriptNavigation = { awayFromBottom: false, unseenOutput: false }
  private navigationTimer: ReturnType<typeof setTimeout> | null = null
  private pendingStream = ""
  private streamTimer: ReturnType<typeof setTimeout> | null = null
  private codeRailColor: RGBA

  constructor(
    private readonly renderer: CliRenderer,
    private theme: TranscriptTheme,
    private readonly treeSitterClient: TreeSitterClient,
    private readonly onNavigationChange?: (state: TranscriptNavigation) => void,
    private readonly workspace = "",
  ) {
    this.codeRailColor = parseColor(theme.border)
    this.root = new ScrollBoxRenderable(renderer, {
      id: "nanobot-tui-transcript",
      width: "100%",
      minHeight: 0,
      flexGrow: 0,
      scrollX: false,
      scrollY: true,
      stickyScroll: true,
      stickyStart: "bottom",
      viewportCulling: true,
      contentOptions: {
        flexDirection: "column",
        minHeight: 0,
        paddingTop: 1,
        paddingBottom: 1,
        paddingLeft: 1,
        paddingRight: 1,
      },
      verticalScrollbarOptions: { visible: false },
      horizontalScrollbarOptions: { visible: false },
      onMouseScroll: () => this.scheduleNavigationUpdate(),
    })
    hideScrollbars(this.root)
    this.diagrams = new TranscriptDiagrams(renderer, this.root, theme.diagramColors)
  }

  setTheme(theme: TranscriptTheme): void {
    const previousSyntax = this.theme.syntax
    this.theme = theme
    this.diagrams.setTheme(theme.diagramColors)
    this.codeRailColor = parseColor(theme.border)
    for (const { renderable, tone } of this.styledText) renderable.fg = theme[tone]
    for (const { text, phase } of this.compactions.values()) {
      text.fg = phase === "failed" ? theme.error : theme.muted
    }
    for (const message of this.userRows.values()) {
      message.renderable.content = this.userMessageContent(
        message.content,
        message.media,
        message.displayContent,
      )
    }
    for (const renderable of this.markdown) {
      renderable.fg = theme.text
      renderable.syntaxStyle = theme.syntax
    }
    for (const frame of this.frames) frame.borderColor = theme.border
    for (const row of this.userRows.keys()) {
      row.backgroundColor = theme.userBackground
        ? parseColor(theme.userBackground)
        : RGBA.defaultBackground()
    }
    // Markdown may still be rendering this frame. Release the prior native
    // style only after the renderer reaches idle, matching OpenCode's retained
    // theme lifecycle and avoiding both leaks and use-after-free transitions.
    void this.renderer.idle().catch(() => {}).finally(() => previousSyntax.destroy())
  }

  header(options: TranscriptHeader): void {
    const row = new BoxRenderable(this.renderer, {
      id: this.id("header-row"),
      width: "100%",
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor: this.theme.border,
      paddingLeft: 1,
      paddingRight: 1,
    })
    const title = this.createText(`>_  nanobot  v${options.version}`, "text", true)
    const context = this.createText(["", options.workspace].join("\n"), "muted")
    row.add(title)
    row.add(context)
    this.root.add(row)
    this.frames.add(row)
    this.wrote = true
  }

  reset(header: TranscriptHeader): void {
    this.diagrams.reset()
    if (this.navigationTimer) clearTimeout(this.navigationTimer)
    this.navigationTimer = null
    this.clearStreamTimer()
    this.pendingStream = ""
    for (const child of [...this.root.getChildren()]) {
      this.root.remove(child)
      child.destroyRecursively()
    }
    this.live = null
    this.activity = null
    this.styledText.length = 0
    this.markdown.clear()
    this.activities.clear()
    this.compactions.clear()
    this.frames.clear()
    this.userRows.clear()
    this.userTurns.clear()
    this.editSelection = null
    this.failedTurnIds.clear()
    this.wrote = false
    this.nextId = 0
    this.navigation = { awayFromBottom: false, unseenOutput: false }
    hideScrollbars(this.root)
    this.header(header)
    this.emitNavigation()
  }

  history(messages: HistoryMessage[]): void {
    for (const message of messages) {
      if (message.compaction) this.compaction(message.compaction)
      else if (message.role === "user") {
        this.user(message.content, message.turnId, message.media, undefined, message.editSourceId)
      }
      else if (message.role === "assistant") this.assistant(message.content, message.renderAs)
      else if (message.role === "error") this.turnFailure(message.content, message.turnId)
      else if (message.fileEdits?.length) this.fileEdits(message.fileEdits)
      else this.progress(message.content, message.toolEvents)
    }
    this.finishActivity()
  }

  async prependHistory(messages: HistoryMessage[]): Promise<void> {
    if (messages.length === 0) return
    const previousTop = this.root.scrollTop
    const previousHeight = this.root.scrollHeight
    let index = 1
    for (const message of messages) {
      if (message.compaction) {
        if (this.compaction(message.compaction, index)) index += 1
      } else if (message.role === "user") {
        if (message.turnId && this.userTurns.has(message.turnId)) continue
        this.writeUser(message.content, message.media, index++, undefined, message.turnId, message.editSourceId)
      } else if (message.role === "assistant") {
        this.writeAnswer(message.content, message.renderAs, index++)
      } else if (message.role === "error") {
        if (this.turnFailure(message.content, message.turnId, index)) index += 1
      } else {
        const activity = this.createActivity(index++)
        const events: ToolProgressEvent[] = message.fileEdits?.length
          ? message.fileEdits.map((edit) => ({
              call_id: `file:${edit.call_id || edit.path || "unknown"}`,
              phase: edit.status === "error" ? "error" : edit.phase,
              name: edit.tool || "edit_file",
              arguments: { path: edit.path, stat: edit.error || formatDiffStat(edit) },
            }))
          : message.toolEvents || []
        this.updateActivity(activity, message.content, events)
      }
    }
    this.renderer.requestRender()
    await this.renderer.idle()
    this.root.scrollTop = previousTop + Math.max(0, this.root.scrollHeight - previousHeight)
  }

  get atTop(): boolean {
    return this.root.scrollTop <= 0
  }

  user(
    content: string,
    turnId?: string,
    media: readonly UserMessageMedia[] = [],
    displayContent?: string,
    editSourceId?: string,
  ): boolean {
    if (turnId && this.userTurns.has(turnId)) return false
    this.noteOutput()
    this.finishActivity()
    this.writeUser(content, media, undefined, displayContent, turnId, editSourceId)
    return true
  }

  acceptUser(turnId: string): void {
    const row = this.userTurns.get(turnId)
    if (row) row.editSourceId ??= editSourceId({ text: row.content, turn_id: turnId, media_urls: row.media })
  }

  selectEditable(direction: "latest" | -1 | 1): EditablePrompt | null {
    // Render order includes prepended pages; insertion order does not.
    const choices = this.root.getChildren().flatMap((row) => {
      const item = this.userRows.get(row as BoxRenderable)
      return item?.editSourceId ? [{ row, item, sourceId: item.editSourceId }] : []
    })
    const index = direction === "latest" ? choices.length - 1
      : choices.findIndex(({ item }) => item === this.editSelection) + direction
    const choice = choices[index]
    if (!choice) return null
    this.clearEditSelection()
    this.editSelection = choice.item
    choice.item.marker.content = "▶"
    choice.item.renderable.attributes = TextAttributes.BOLD | TextAttributes.UNDERLINE
    this.root.scrollChildIntoView(choice.row.id)
    this.updateNavigation(false)
    return { sourceId: choice.sourceId, content: choice.item.content, hasMedia: !!choice.item.media.length }
  }

  clearEditSelection(): void {
    if (!this.editSelection) return
    this.editSelection.marker.content = "›"
    this.editSelection.renderable.attributes = 0
    this.editSelection = null
  }

  assistant(content: string, renderAs?: "text"): void {
    if (!(renderAs === "text" ? content : content.trim())) return
    this.noteOutput()
    this.finishActivity()
    this.writeAnswer(content, renderAs)
  }

  notice(content: string, error = false): void {
    this.noteOutput()
    this.finishActivity()
    this.writeRole(error ? "×" : "", content, error ? "error" : "muted")
  }

  deliveryFailure(content: string): void {
    // This notice can arrive mid-stream. Leave the current answer and activity row open.
    this.noteOutput()
    this.writeRole("×", content, "error")
  }

  turnFailure(content: string, turnId?: string, index?: number): boolean {
    if (turnId && this.failedTurnIds.has(turnId)) return false
    if (index === undefined) this.notice(content, true)
    else this.writeRole("×", content, "error", index)
    if (turnId) this.failedTurnIds.add(turnId)
    return true
  }

  compaction(compaction: ContextCompaction, index?: number): boolean {
    let entry = this.compactions.get(compaction.id)
    // Hydration can replay a terminal state before an already queued start event.
    if (!acceptsCompactionPhase(entry?.phase, compaction.phase)) return false
    const added = !entry
    if (index === undefined) {
      this.noteOutput()
      if (added) this.finishActivity()
    }
    if (!entry) {
      const row = this.createRow("compaction")
      const text = this.createText("", "muted", false, "compaction-status")
      row.add(text)
      this.root.add(row, index)
      this.wrote = true
      entry = { phase: compaction.phase, text }
      this.compactions.set(compaction.id, entry)
    }
    entry.phase = compaction.phase
    const marker = { started: "≋ ", succeeded: "✓ ", cancelled: "", failed: "× " }[compaction.phase]
    const label = renderCommandResult({ command: "/compact", parts: [{ key: `compact.${compaction.phase}`, values: {} }] }, terminalLocale())
    entry.text.content = `  ${marker}${label}`
    entry.text.fg = compaction.phase === "failed" ? this.theme.error : this.theme.muted
    return added
  }

  stream(delta: string): void {
    if (!delta) return
    this.noteOutput()
    if (!this.live) {
      this.finishActivity()
      const markdown = this.createMarkdown("", true, "assistant-stream")
      const row = this.writeAssistant(markdown)
      this.live = { row, markdown, content: "" }
    }
    if (!this.live.content && !this.pendingStream) {
      this.live.content = delta
      this.live.markdown.content = renderLatexAsUnicode(delta)
      return
    }
    this.pendingStream += delta
    if (this.streamTimer) return
    this.streamTimer = setTimeout(() => this.flushStream(), STREAM_FLUSH_MS)
  }

  finishStream(fallback = ""): void {
    this.flushStream()
    if (this.live) {
      const content = fallback || this.live.content
      // Finalize the retained Markdown node in place. This preserves scroll
      // anchors and avoids the one-frame jump caused by replacing the row.
      this.live.markdown.content = renderLatexAsUnicode(content)
      this.live.markdown.streaming = false
      const state = this.diagramStates.get(this.live.markdown)
      if (state) state.settled = true
      this.live.markdown.requestRender()
      this.live = null
    } else if (fallback.trim()) {
      this.assistant(fallback)
    }
  }

  reconcileStream(content: string): void {
    if (!content || !this.live) return
    this.clearStreamTimer()
    this.pendingStream = ""
    this.live.content = content
    this.live.markdown.content = renderLatexAsUnicode(content)
  }

  progress(content: string, events: ToolProgressEvent[] = []): string {
    if (events.length === 0 && !content.split("\n").some((line) => cleanProgress(line))) return ""
    this.noteOutput()
    if (!this.activity) this.activity = this.createActivity()
    return this.updateActivity(this.activity, content, events)
  }

  fileEdits(edits: FileEditEvent[]): string {
    return this.progress("", edits.map((edit) => ({
      call_id: `file:${edit.call_id || edit.path || "unknown"}`,
      phase: edit.status === "error" ? "error" : edit.phase,
      name: edit.tool || "edit_file",
      arguments: { path: edit.path, stat: edit.error || formatDiffStat(edit) },
    })))
  }

  finishActivity(): void {
    this.activity = null
  }

  toggleActivityDetails(): boolean | null {
    const activity = [...this.activities]
      .filter((item) => item.lines.length > ACTIVITY_PREVIEW_LINES)
      .at(-1)
    if (!activity) return null
    activity.expanded = !activity.expanded
    this.renderActivity(activity)
    return activity.expanded
  }

  scrollByPage(direction: -1 | 1): void {
    this.root.scrollBy(direction * Math.max(3, Math.floor(this.root.height * 0.7)))
    this.scheduleNavigationUpdate()
  }

  scrollToEdge(edge: "top" | "bottom"): void {
    this.root.scrollTo(edge === "top" ? 0 : this.root.scrollHeight)
    if (edge === "bottom") this.updateNavigation(false, true)
    else this.scheduleNavigationUpdate()
  }

  destroy(): void {
    this.diagrams.destroy()
    if (this.navigationTimer) clearTimeout(this.navigationTimer)
    this.clearStreamTimer()
    this.pendingStream = ""
    this.live = null
    this.activity = null
    this.compactions.clear()
    this.frames.clear()
    this.userRows.clear()
    this.userTurns.clear()
    this.editSelection = null
    this.theme.syntax.destroy()
  }

  private flushStream(): void {
    this.clearStreamTimer()
    if (!this.live || !this.pendingStream) return
    this.live.content += this.pendingStream
    this.pendingStream = ""
    this.live.markdown.content = renderLatexAsUnicode(this.live.content)
  }

  private clearStreamTimer(): void {
    if (this.streamTimer) clearTimeout(this.streamTimer)
    this.streamTimer = null
  }

  private noteOutput(): void {
    this.updateNavigation(true)
  }

  private scheduleNavigationUpdate(): void {
    if (this.navigationTimer) clearTimeout(this.navigationTimer)
    this.navigationTimer = setTimeout(() => {
      this.navigationTimer = null
      this.updateNavigation(false)
    }, 0)
  }

  private updateNavigation(output: boolean, forceBottom = false): void {
    const awayFromBottom = forceBottom ? false : !this.isAtBottom()
    const unseenOutput = awayFromBottom
      ? this.navigation.unseenOutput || output
      : false
    if (
      awayFromBottom === this.navigation.awayFromBottom
      && unseenOutput === this.navigation.unseenOutput
    ) return
    this.navigation = { awayFromBottom, unseenOutput }
    this.emitNavigation()
  }

  private isAtBottom(): boolean {
    const bottom = Math.max(0, this.root.scrollHeight - this.root.height)
    return this.root.scrollTop >= bottom - 1
  }

  private emitNavigation(): void {
    this.onNavigationChange?.({ ...this.navigation })
  }

  private id(prefix: string): string {
    this.nextId += 1
    return `${prefix}-${this.nextId}`
  }

  private createRow(kind = "row", direction: "column" | "row" = "column"): BoxRenderable {
    return new BoxRenderable(this.renderer, {
      id: this.id(`${kind}-row`),
      width: "100%",
      marginTop: this.wrote ? 1 : 0,
      flexDirection: direction,
    })
  }

  private createActivity(index?: number): ActivityBuilder {
    const row = this.createRow("activity")
    const text = new TextRenderable(this.renderer, {
      id: this.id("agent-activity"),
      content: "",
      width: "100%",
      wrapMode: "word",
      fg: this.theme.muted,
    })
    row.add(text)
    this.root.add(row, index)
    this.styledText.push({ renderable: text, tone: "muted" })
    this.wrote = true
    const activity: Activity = { text, lines: [], expanded: false }
    this.activities.add(activity)
    return { activity, keys: new Map(), events: new Map() }
  }

  private updateActivity(
    { activity, keys, events: byId }: ActivityBuilder,
    content: string,
    events: ToolProgressEvent[] = [],
  ): string {
    const projected = events.map((event) => {
      const key = event.call_id ? `tool:${event.call_id}` : ""
      const merged = key ? mergeToolEvent(byId.get(key), event) : event
      if (key) byId.set(key, merged)
      return { key, line: renderToolEvent(merged, { workspace: this.workspace }) }
    })
    const lines = events.length > 0
      ? projected.map(({ line }) => line).filter(Boolean)
      : content.split("\n").map(cleanProgress).filter(Boolean)
    for (const [index, line] of lines.entries()) {
      const key = projected[index]?.key || undefined
      const existing = key ? keys.get(key) : undefined
      if (existing !== undefined) {
        activity.lines[existing] = line
      } else if (line !== activity.lines.at(-1)) {
        if (key) keys.set(key, activity.lines.length)
        activity.lines.push(line)
      }
    }
    this.renderActivity(activity)
    return lines.at(-1) || ""
  }

  private renderActivity(activity: Activity): void {
    if (activity.expanded || activity.lines.length <= ACTIVITY_PREVIEW_LINES) {
      activity.text.content = activity.lines.join("\n")
      return
    }
    const visible = activityPreview(activity.lines).slice(-(ACTIVITY_PREVIEW_LINES - 1))
    const visibleSteps = visible.reduce((total, item) => total + item.steps, 0)
    const hidden = activity.lines.length - visibleSteps
    const disclosure = hidden > 0 ? `${hidden} earlier steps` : `${activity.lines.length} steps`
    activity.text.content = [
      `  … ${disclosure}  Ctrl+O expand`,
      ...visible.map((item) => item.text),
    ].join("\n")
  }

  private createText(
    content: string | StyledText,
    tone: "text" | "muted" | "error" | "user",
    bold = false,
    id = "text",
  ): TextRenderable {
    const text = new TextRenderable(this.renderer, {
      id: this.id(id),
      content,
      width: "100%",
      wrapMode: "word",
      fg: this.theme[tone],
      attributes: bold ? TextAttributes.BOLD : 0,
    })
    this.styledText.push({ renderable: text, tone })
    return text
  }

  private writeRole(
    marker: string,
    content: string | StyledText,
    tone: "muted" | "error" | "user",
    index?: number,
  ) {
    const row = this.createRow(tone === "user" ? "user" : "notice", "row")
    if (tone === "user") {
      row.backgroundColor = this.theme.userBackground
        ? parseColor(this.theme.userBackground)
        : RGBA.defaultBackground()
    }
    const prefix = this.createText(marker, tone, true, "role-marker")
    prefix.width = 2
    prefix.flexShrink = 0
    const text = this.createText(content, tone === "user" ? "text" : tone, false, "role-content")
    text.width = "auto"
    text.minWidth = 0
    text.flexGrow = 1
    row.add(prefix)
    row.add(text)
    this.root.add(row, index)
    this.wrote = true
    return { row, prefix, text }
  }

  private writeUser(
    content: string,
    media: readonly UserMessageMedia[] = [],
    index?: number,
    displayContent?: string,
    turnId?: string,
    editSourceId?: string,
  ): void {
    const retainedMedia = [...media]
    const { row, prefix, text } = this.writeRole(
      "›",
      this.userMessageContent(content, retainedMedia, displayContent),
      "user",
      index,
    )
    const item = { marker: prefix, renderable: text, content, media: retainedMedia, displayContent, editSourceId }
    this.userRows.set(row, item)
    if (turnId) this.userTurns.set(turnId, item)
  }

  private userMessageContent(
    content: string,
    media: readonly UserMessageMedia[],
    displayContent?: string,
  ): StyledText {
    const { imageLabels, attachmentNames } = projectUserMessage(media)
    const chunks: TextChunk[] = []
    const append = (text: string) => {
      if (text) chunks.push({ __isChunk: true, text })
    }
    const nextLine = () => {
      if (chunks.length) append("\n")
    }

    if (displayContent !== undefined) {
      const ranges = imageLabels
        .map((label) => ({ label, start: displayContent.indexOf(label) }))
        .filter(({ start }) => start >= 0)
        .sort((left, right) => left.start - right.start)
      let cursor = 0
      for (const { label, start } of ranges) {
        append(displayContent.slice(cursor, start))
        chunks.push({
          __isChunk: true,
          text: label,
          fg: parseColor(this.theme.user),
          attributes: TextAttributes.BOLD,
        })
        cursor = start + label.length
      }
      append(displayContent.slice(cursor))
    } else {
      append(content)
    }
    if (displayContent === undefined && imageLabels.length) {
      if (chunks.length) append(" ")
      for (const [index, label] of imageLabels.entries()) {
        if (index > 0) append(" ")
        chunks.push({
          __isChunk: true,
          text: label,
          fg: parseColor(this.theme.user),
          attributes: TextAttributes.BOLD,
        })
      }
    }
    if (attachmentNames.length) {
      nextLine()
      append(`Attachments: ${attachmentNames.join(", ")}`)
    }
    return new StyledText(chunks)
  }

  private decorateCodeBlock(code: CodeRenderable): CodeRenderable {
    code.marginLeft = CODE_RAIL_INDENT
    const render = code.render.bind(code)
    code.render = (buffer, deltaTime) => {
      render(buffer, deltaTime)
      for (let row = 0; row < code.height; row += 1) {
        buffer.drawText(
          "│",
          code.screenX - CODE_RAIL_INDENT,
          code.screenY + row,
          this.codeRailColor,
        )
      }
    }
    return code
  }

  private createMarkdown(content: string, streaming: boolean, id = "markdown"): MarkdownRenderable {
    const state = { settled: !streaming }
    const markdown = new MarkdownRenderable(this.renderer, {
      id: this.id(id),
      content: renderLatexAsUnicode(content),
      width: "auto",
      minWidth: 0,
      flexGrow: 1,
      flexShrink: 1,
      fg: this.theme.text,
      syntaxStyle: this.theme.syntax,
      streaming,
      internalBlockMode: "top-level",
      renderNode: (token, context) => {
        if (token.type !== "code") return undefined
        const code = context.defaultRender()
        if (!(code instanceof CodeRenderable)) return code
        this.decorateCodeBlock(code)
        if (token.lang?.trim().toLowerCase() === "mermaid") {
          return this.diagrams.create(token.text, code, state, this.id("mermaid"))
        }
        return code
      },
      tableOptions: {
        style: "columns",
        widthMode: "full",
        columnFitter: "balanced",
        wrapMode: "word",
      },
      treeSitterClient: this.treeSitterClient,
    })
    this.markdown.add(markdown)
    this.diagramStates.set(markdown, state)
    return markdown
  }

  private writeAnswer(content: string, renderAs?: "text", index?: number): void {
    if (renderAs !== "text") {
      this.writeAssistant(this.createMarkdown(content, false), index)
      return
    }
    const text = this.createText(content, "text", false, "assistant-text")
    text.width = "auto"
    text.minWidth = 0
    text.flexGrow = 1
    text.flexShrink = 1
    this.writeAssistant(text, index)
  }

  private writeAssistant(content: MarkdownRenderable | TextRenderable, index?: number): BoxRenderable {
    const row = this.createRow("assistant", "row")
    const prefix = this.createText("•", "muted", false, "role-marker")
    prefix.width = 2
    prefix.flexShrink = 0
    row.add(prefix)
    row.add(content)
    this.root.add(row, index)
    this.wrote = true
    return row
  }
}

function cleanProgress(value: string): string {
  const text = value.trim().replace(/^\*\*(.*?)\*\*$/u, "$1").replace(/\s+/gu, " ")
  return text ? `  ${text}` : ""
}

function activityPreview(lines: readonly string[]): ActivityPreviewItem[] {
  const preview: ActivityPreviewItem[] = []
  for (const line of lines) {
    const match = line.match(/^  ([›✓]) (Read|Edited|Editing)  /u)
    const group = match ? `${match[1]}:${match[2]}` : undefined
    const previous = preview.at(-1)
    if (match && group && previous?.group === group) {
      previous.steps += 1
      previous.text = `  ${match[1]} ${match[2]} ${previous.steps} files`
      continue
    }
    preview.push({ text: line, steps: 1, ...(group ? { group } : {}) })
  }
  return preview
}

function formatDiffStat(edit: FileEditEvent): string {
  const added = typeof edit.added === "number" ? `+${edit.added}` : ""
  const deleted = typeof edit.deleted === "number" ? `-${edit.deleted}` : ""
  return [added, deleted].filter(Boolean).join(" ")
}
