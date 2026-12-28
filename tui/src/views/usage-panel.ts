import {
  BoxRenderable,
  StyledText,
  TextAttributes,
  TextRenderable,
  parseColor,
  type CliRenderer,
  type ColorInput,
  type TextChunk,
} from "@opentui/core"

import { formatTokenCount } from "./context-panel"
import type { SessionUsageSnapshot } from "../client"

export interface UsagePanelTheme {
  text: ColorInput
  muted: ColorInput
  border: ColorInput
  accent: ColorInput
  cached: ColorInput
  warning: ColorInput
  error: ColorInput
  selectedBackground?: ColorInput
}

function known(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function chunk(text: string, color: ColorInput, bold = false, attributes = 0): TextChunk {
  return {
    __isChunk: true,
    text,
    fg: parseColor(color),
    attributes: attributes | (bold ? TextAttributes.BOLD : 0),
  }
}

export class UsagePanel {
  readonly root: BoxRenderable
  private readonly body: TextRenderable
  private snapshot: SessionUsageSnapshot = { context: null, rounds: [] }
  private selected = 0
  private windowStart = 0
  private message = ""
  private width = 68
  private height = 24

  constructor(renderer: CliRenderer, private theme: UsagePanelTheme) {
    this.root = new BoxRenderable(renderer, {
      id: "nanobot-tui-usage-panel",
      width: "100%",
      maxWidth: 72,
      flexShrink: 0,
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      paddingLeft: 1,
      paddingRight: 1,
      visible: false,
    })
    this.body = new TextRenderable(renderer, {
      id: "nanobot-tui-usage-body",
      width: "100%",
      content: "",
      wrapMode: "none",
    })
    this.root.add(this.body)
  }

  get visible(): boolean {
    return this.root.visible
  }

  showMessage(message: string): void {
    this.message = message
    this.root.visible = true
    this.render()
  }

  show(snapshot: SessionUsageSnapshot): void {
    this.snapshot = snapshot
    this.selected = Math.max(0, snapshot.rounds.length - 1)
    this.windowStart = Math.max(0, snapshot.rounds.length - Math.max(1, this.width))
    this.message = ""
    this.root.visible = true
    this.render()
  }

  hide(): void {
    this.root.visible = false
  }

  move(direction: -1 | 1): void {
    this.selected = Math.max(0, Math.min(this.snapshot.rounds.length - 1, this.selected + direction))
    this.render()
  }

  resize(terminalWidth: number, terminalHeight: number): void {
    this.width = Math.max(1, Math.min(72, terminalWidth - 2) - 4)
    this.height = terminalHeight
    this.render()
  }

  setTheme(theme: UsagePanelTheme): void {
    this.theme = theme
    this.root.borderColor = theme.border
    this.render()
  }

  private render(): void {
    if (!this.visible) return
    const { theme, width } = this
    const compact = this.height < 20
    const tiny = this.height < 14
    const chunks: TextChunk[] = []
    const line = (text: string, color = theme.text, bold = false) => {
      chunks.push(chunk(`${text}\n`, color, bold))
    }
    const heading = (left: string, right: string) => {
      line(`${left}${" ".repeat(Math.max(1, width - left.length - right.length))}${right}`)
    }
    if (this.message) {
      line("Usage", theme.accent, true)
      line(this.message, theme.muted)
    } else {
      const context = this.snapshot.context
      if (context && known(context.tokens)) {
        const window = context.windowTokens
        const percent = known(window) && window > 0
          ? Math.min(100, Math.round(context.tokens / window * 100)) : null
        heading(
          `Context ${formatTokenCount(context.tokens)} / ${known(window) && window > 0 ? formatTokenCount(window) : "?"}`,
          percent === null ? "" : `${percent}%`,
        )
        if (percent !== null && !compact) {
          const filled = Math.round(percent / 100 * width)
          const color = percent >= 90 ? theme.error : percent >= 75 ? theme.warning : theme.muted
          chunks.push(chunk("━".repeat(filled), color), chunk(`${"─".repeat(width - filled)}\n`, theme.border))
        }
      } else {
        line("Context unavailable", theme.muted)
      }
      const rounds = this.snapshot.rounds
      if (!rounds.length) {
        line("No model-call usage available yet", theme.muted)
      } else {
        if (!compact) line("")
        const maxVisible = Math.max(1, width)
        const visibleCount = Math.min(rounds.length, maxVisible)
        const maxStart = Math.max(0, rounds.length - visibleCount)
        if (this.selected < this.windowStart) {
          this.windowStart = this.selected
        } else if (this.selected >= this.windowStart + visibleCount) {
          this.windowStart = this.selected - visibleCount + 1
        }
        this.windowStart = Math.max(0, Math.min(maxStart, this.windowStart))
        const visibleRounds = rounds.slice(this.windowStart, this.windowStart + visibleCount)
        const selectedOffset = this.selected - this.windowStart
        const windowed = visibleCount < rounds.length

        const inputs = visibleRounds.map((round) => round.prompt_tokens ?? 0)
        const max = Math.max(1, ...inputs)
        if (!tiny) {
          if (windowed) {
            const leftArrow = this.windowStart > 0 ? "‹ " : ""
            const rightArrow = this.windowStart + visibleCount < rounds.length ? " ›" : ""
            const range = `${leftArrow}${this.windowStart + 1}–${this.windowStart + visibleCount}${rightArrow}`
            const title = width < 48 ? `Rounds ${range}` : `Recent rounds ${range}`
            const rightFull = `Input tokens (max ${formatTokenCount(max)})`
            const rightShort = `max ${formatTokenCount(max)}`
            heading(title, title.length + 1 + rightFull.length <= width ? rightFull : rightShort)
          } else {
            heading(width < 48 ? "Rounds" : "Recent rounds", `Input tokens (max ${formatTokenCount(max)})`)
          }
        }
        const chartHeight = Math.max(1, Math.min(6, this.height - 18))
        const slot = Math.max(1, Math.floor(width / visibleRounds.length))
        const barWidth = Math.min(3, Math.max(1, slot - 1))
        const blocks = " ▁▂▃▄▅▆▇█"
        const splitColors = !parseColor(theme.cached).equals(parseColor(theme.accent))
        const selectedBgRaw = theme.selectedBackground ? parseColor(theme.selectedBackground) : null
        const selectedBg = selectedBgRaw && selectedBgRaw.intent !== "default" ? selectedBgRaw : null
        const hasMultiple = visibleRounds.length > 1
        const bars = visibleRounds.map((round, index) => {
          const input = inputs[index] ?? 0
          const units = Math.max(1, Math.round(input / max * chartHeight * 8))
          const cachedUnits = known(round.cached_tokens)
            ? Math.min(units, Math.round(Math.min(input, round.cached_tokens) / max * chartHeight * 8))
            : null
          return { units, cachedUnits, selected: index === selectedOffset }
        })
        if (!compact) {
          const leftPad = Math.floor((barWidth - 1) / 2)
          const rightPad = slot - leftPad - 1
          bars.forEach(({ selected }) => {
            if (selected) {
              if (leftPad > 0) chunks.push(chunk(" ".repeat(leftPad), theme.muted))
              chunks.push(chunk("▼", theme.text, true))
              if (rightPad > 0) chunks.push(chunk(" ".repeat(rightPad), theme.muted))
            } else {
              chunks.push(chunk(" ".repeat(slot), theme.muted))
            }
          })
          line("")
        }
        for (let row = chartHeight - 1; row >= 0; row -= 1) {
          bars.forEach(({ units, cachedUnits, selected }) => {
            const fill = Math.max(0, Math.min(8, units - row * 8))
            const cachedFill = cachedUnits === null ? null
              : Math.max(0, Math.min(fill, cachedUnits - row * 8))
            const attrs = selected
              ? TextAttributes.BOLD | (row === 0 ? TextAttributes.UNDERLINE : 0)
              : hasMultiple ? TextAttributes.DIM : 0
            if (splitColors && fill === 8 && cachedFill !== null && cachedFill > 0 && cachedFill < 8) {
              const cell = chunk((blocks[cachedFill] ?? " ").repeat(barWidth), theme.cached, false, attrs)
              cell.bg = parseColor(theme.accent)
              chunks.push(cell)
            } else {
              // A partial cell can contain cached, uncached and empty regions but has only two colors.
              const color = cachedFill === null ? theme.muted
                : cachedFill > 0 && cachedFill * 2 >= fill ? theme.cached : theme.accent
              const cell = chunk((blocks[fill] ?? " ").repeat(barWidth), color, false, attrs)
              if (selected && selectedBg) cell.bg = selectedBg
              chunks.push(cell)
            }
            if (slot > barWidth) chunks.push(chunk(" ".repeat(slot - barWidth), theme.muted))
          })
          line("")
        }
        const round = rounds[this.selected]
        if (round && !tiny) {
          const input = round.prompt_tokens ?? 0
          const count = (value: number | undefined) => known(value) ? value.toLocaleString("en-US") : "?"
          line(`${width < 48 ? "" : "Round "}${this.selected + 1}/${rounds.length}  In ${count(input)}  Out ${count(round.completion_tokens)}`)
          const cache = known(round.cached_tokens)
            ? `${input > 0 ? Math.round(Math.min(input, round.cached_tokens) / input * 100) : 0}%` : "?"
          const time = known(round.generation_ms) ? `  ${(round.generation_ms / 1000).toFixed(1)}s` : ""
          if (!compact) {
            const estimated = known(round.estimated_tokens) && round.estimated_tokens > 0
            line(`Cache ${cache}${time}${estimated && width >= 48 ? "  includes estimated usage" : ""}`, theme.muted)
            if (estimated && width < 48) line("Includes estimated usage", theme.muted)
          }
        }
        if (!compact) {
          chunks.push(
            chunk("■ ", theme.accent), chunk("Uncached  ", theme.muted),
            chunk("■ ", theme.cached), chunk("Cached  ", theme.muted),
            chunk(width < 48 ? "■ Unknown\n" : "■ Unknown cache\n", theme.muted),
          )
        }
      }
    }
    const last = chunks.at(-1)
    if (last) last.text = last.text.replace(/\n$/u, "")
    this.body.content = new StyledText(chunks)
  }
}
