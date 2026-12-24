import { StyledText, TextAttributes, parseColor, type ColorInput, type TextChunk } from "@opentui/core"

import { commandPaletteCopy } from "../menus/command-palette-copy"
import { terminalLocale } from "../platform/locale"

interface FooterHint {
  key: string
  label: string
}

export interface FooterHintTheme {
  accent: ColorInput
  muted: ColorInput
}

export type FooterMode =
  | "mention"
  | "skill"
  | "runtime"
  | "active"
  | "branch"
  | "command"
  | "session"
  | "agent"
  | "agent-edit"
  | "agent-reply"
  | "context"
  | "usage"
  | "history"
  | "ready"

export function contextualFooterHints(
  mode: FooterMode,
  width: number,
  theme: FooterHintTheme,
): StyledText {
  return footerHints(hintsFor(mode, width), theme)
}

export function footerTelemetry(
  contextTokens: number | null,
  contextWindowTokens: number | null,
  theme: FooterHintTheme,
): StyledText {
  if (
    typeof contextTokens !== "number"
    || !Number.isFinite(contextTokens)
    || contextTokens < 0
    || typeof contextWindowTokens !== "number"
    || !Number.isFinite(contextWindowTokens)
    || contextWindowTokens <= 0
  ) return new StyledText([])
  const percentage = Math.min(100, Math.round(
    contextTokens * 100 / contextWindowTokens,
  ))
  return new StyledText([chunk(`${percentage}% context`, theme.accent, true)])
}

function footerHints(hints: readonly FooterHint[], theme: FooterHintTheme): StyledText {
  const chunks: TextChunk[] = []
  hints.forEach((hint, index) => {
    if (index) chunks.push(chunk("   ", theme.muted))
    chunks.push(chunk(hint.key, theme.accent, true))
    chunks.push(chunk(` ${hint.label}`, theme.muted))
  })
  return new StyledText(chunks)
}

function hintsFor(
  mode: FooterMode,
  width: number,
): FooterHint[] {
  if (mode === "runtime") return width >= 64
    ? [hint("↑↓/click", "choose"), hint("enter", "apply"), hint("esc", "close")]
    : [hint("enter", "apply"), hint("esc", "close")]
  if (mode === "mention" || mode === "skill") return width >= 64
    ? [hint("↑↓", "choose"), hint("tab/enter", "insert"), hint("esc", "close")]
    : [hint("enter", "insert"), hint("esc", "close")]
  if (mode === "active") return []
  if (mode === "branch") return width >= 64
    ? [hint("type", "filter"), hint("↑↓", "choose"), hint("enter", "branch"), hint("esc", "close")]
    : [hint("enter", "branch"), hint("esc", "close")]
  if (mode === "command") {
    const copy = commandPaletteCopy(terminalLocale())
    return [
      ...(width >= 72 ? [hint("↑↓", copy.choose)] : []),
      hint("tab", copy.complete), hint("esc", copy.close),
    ]
  }
  if (mode === "agent-edit") return [hint("enter", "save"), hint("esc", "cancel")]
  if (mode === "agent-reply") return [hint("enter", "send"), hint("esc", "cancel")]
  if (mode === "agent") return width >= 64
    ? [hint("type", "filter"), hint("↑↓", "choose"), hint("enter", "select"), hint("esc", "back")]
    : [hint("enter", "select"), hint("esc", "back")]
  if (mode === "session") return width >= 64
    ? [hint("type", "filter"), hint("↑↓", "choose"), hint("enter", "open"), hint("esc", "close")]
    : [hint("enter", "open"), hint("esc", "close")]
  if (mode === "usage") return [hint("←→", "round"), hint("esc", "close")]
  if (mode === "context") return [hint("esc", "close"), hint("pgup/pgdn", "scroll")]
  if (mode === "history") return width >= 72
    ? [hint("ctrl+end", "latest"), hint("pgup/pgdn", "scroll")]
    : width >= 48 ? [hint("ctrl+end", "latest")] : []
  return []
}

function hint(key: string, label: string): FooterHint {
  return { key, label }
}

function chunk(text: string, color: ColorInput, bold = false): TextChunk {
  return {
    __isChunk: true,
    text,
    fg: parseColor(color),
    attributes: bold ? TextAttributes.BOLD : 0,
  }
}
