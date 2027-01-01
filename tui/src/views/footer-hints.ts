import { StyledText, TextAttributes, parseColor, type ColorInput, type TextChunk } from "@opentui/core"

import { footerHintCopy, terminalLocale } from "../platform/locale"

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
  | "context"
  | "usage"
  | "recovery"
  | "recovery-dismiss"
  | "history"
  | "ready"

export function contextualFooterHints(
  mode: FooterMode,
  width: number,
  theme: FooterHintTheme,
  locale = terminalLocale(),
): StyledText {
  return footerHints(hintsFor(mode, width, locale), theme)
}

export function footerTelemetry(
  contextTokens: number | null,
  contextWindowTokens: number | null,
  theme: FooterHintTheme,
  locale = terminalLocale(),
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
  return new StyledText([chunk(footerHintCopy(locale).contextUsage(percentage), theme.accent, true)])
}

export function readyFooter(
  width: number,
  contextTokens: number | null,
  contextWindowTokens: number | null,
  theme: FooterHintTheme,
): StyledText {
  const telemetry = footerTelemetry(contextTokens, contextWindowTokens, theme)
  const telemetryWidth = telemetry.chunks.reduce((sum, item) => sum + item.text.length, 0)
  const hintsWidth = telemetryWidth ? Math.max(0, width - telemetryWidth - 18) : width
  const hints = contextualFooterHints("ready", hintsWidth, theme)
  if (!telemetry.chunks.length) return hints
  if (!hints.chunks.length) return telemetry
  return new StyledText([
    ...hints.chunks,
    chunk("   ", theme.muted),
    ...telemetry.chunks,
  ])
}

interface FooterModeCopy {
  commands: string
  edit: string
  exit: string
  steer: string
  queue: string
  stop: string
}

const englishFooterModeCopy: FooterModeCopy = {
  commands: "commands",
  edit: "history",
  exit: "exit",
  steer: "steer",
  queue: "queue",
  stop: "stop",
}

const footerModeMessages: Record<string, FooterModeCopy> = {
  en: englishFooterModeCopy,
  "zh-CN": { commands: "命令", edit: "编辑历史", exit: "退出", steer: "插话", queue: "排队", stop: "停止" },
  "zh-TW": { commands: "指令", edit: "編輯歷史", exit: "離開", steer: "插話", queue: "排隊", stop: "停止" },
  fr: { commands: "commandes", edit: "historique", exit: "quitter", steer: "rediriger", queue: "file", stop: "arrêter" },
  ja: { commands: "コマンド", edit: "履歴編集", exit: "終了", steer: "割り込み", queue: "予約", stop: "停止" },
  ko: { commands: "명령", edit: "기록 편집", exit: "종료", steer: "즉시 전송", queue: "대기열", stop: "중지" },
  es: { commands: "comandos", edit: "historial", exit: "salir", steer: "guiar", queue: "cola", stop: "detener" },
  "pt-BR": { commands: "comandos", edit: "histórico", exit: "sair", steer: "guiar", queue: "fila", stop: "parar" },
  vi: { commands: "lệnh", edit: "lịch sử", exit: "thoát", steer: "gửi ngay", queue: "xếp hàng", stop: "dừng" },
  id: { commands: "perintah", edit: "riwayat", exit: "keluar", steer: "arahkan", queue: "antre", stop: "hentikan" },
}

function footerModeCopy(locale: string): FooterModeCopy {
  return footerModeMessages[locale] ?? englishFooterModeCopy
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
  locale: string,
): FooterHint[] {
  const copy = footerHintCopy(locale)
  if (mode === "runtime") return [
    ...(width >= 76 ? [hint("←→", copy.control)] : []),
    ...(width >= 64 ? [hint(copy.arrowsOrClick, copy.choose)] : []),
    hint("enter", copy.apply), hint("esc", copy.close),
  ]
  if (mode === "mention" || mode === "skill") return width >= 64
    ? [hint("↑↓", copy.choose), hint("tab/enter", copy.insert), hint("esc", copy.close)]
    : [hint("enter", copy.insert), hint("esc", copy.close)]
  if (mode === "active") {
    const active = footerModeCopy(locale)
    if (width >= 72) return [hint("enter", active.steer), hint("tab", active.queue), hint("ctrl+c", active.stop)]
    if (width >= 48) return [hint("tab", active.queue), hint("ctrl+c", active.stop)]
    return width >= 36 ? [hint("ctrl+c", active.stop)] : []
  }
  if (mode === "branch") return width >= 64
    ? [hint(copy.type, copy.filter), hint("↑↓", copy.choose), hint("enter", copy.branch), hint("esc", copy.close)]
    : [hint("enter", copy.branch), hint("esc", copy.close)]
  if (mode === "command") return [
    ...(width >= 72 ? [hint("↑↓", copy.choose)] : []),
    hint("tab", copy.complete), hint("esc", copy.close),
  ]
  if (mode === "session") return width >= 64
    ? [hint(copy.type, copy.filter), hint("↑↓", copy.choose), hint("enter", copy.open), hint("esc", copy.close)]
    : [hint("enter", copy.open), hint("esc", copy.close)]
  if (mode === "usage") return [hint("←→", copy.round), hint("esc", copy.close)]
  if (mode === "context") return [hint("esc", copy.close)]
  if (mode === "recovery") return [hint("ctrl+r", copy.resume), hint("ctrl+x", copy.dismiss)]
  if (mode === "recovery-dismiss") return [hint("ctrl+x", copy.dismiss)]
  if (mode === "history") return width >= 72
    ? [hint("ctrl+end", copy.latest), hint("pgup/pgdn", copy.scroll)]
    : width >= 48 ? [hint("ctrl+end", copy.latest)] : []
  const ready = footerModeCopy(locale)
  if (width >= 76) return [hint("/help", ready.commands), hint("/edit", ready.edit), hint("ctrl+c×2", ready.exit)]
  if (width >= 52) return [hint("/help", ready.commands), hint("/edit", ready.edit)]
  return width >= 36 ? [hint("/help", ready.commands)] : []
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
