import {
  RGBA,
  StyledText,
  SyntaxStyle,
  TextAttributes,
  parseColor,
  rgbToHex,
  type ColorInput,
  type TextChunk,
} from "@opentui/core"

import type { QueuePreviewTheme } from "../composer/queue-preview"
import type { CommandMenuTheme } from "../menus/command-menu"
import type { TranscriptTheme } from "../rendering/transcript"
import type { ContextPanelTheme } from "../views/context-panel"
import type { ConfigEditorTheme } from "../views/config"
import type { DiffViewerTheme } from "../views/diff-viewer"
import type { FooterHintTheme } from "../views/footer-hints"
import type { RecoveryNoticeTheme } from "../views/recovery-notice"
import type { UsagePanelTheme } from "../views/usage-panel"
import type { SelectionColors } from "../platform/selection"

export const IMAGE_PLACEHOLDER_STYLE = "image.placeholder"
export const SHIMMER_INTERVAL_MS = 80
const SHIMMER_PAUSE = 16
const SHIMMER_BAND = 4
const TERMINAL_SHIMMER_BAND = 1

export interface Palette {
  referenceBackground: string
  text: ColorInput
  muted: ColorInput
  faint: ColorInput
  border: ColorInput
  accent: ColorInput
  link: ColorInput
  success: ColorInput
  warning: ColorInput
  error: ColorInput
  user: ColorInput
  userBackground: ColorInput
  warm: ColorInput
  cool: ColorInput
  selection: SelectionColors
}

export const DARK: Palette = {
  referenceBackground: "#0E0F11",
  text: "#ECEDEE",
  muted: "#A1A1AA",
  faint: "#A1A1AA",
  border: "#3F3F46",
  accent: "#EF8E30",
  link: "#60A5FA",
  success: "#5CC489",
  warning: "#F5C451",
  error: "#F87171",
  user: "#EF8E30",
  userBackground: "#2B2C2E",
  warm: "#E9965A",
  cool: "#36B8C7",
  selection: { background: RGBA.fromHex("#3F3F46"), foreground: RGBA.fromHex("#ECEDEE") },
}

export const LIGHT: Palette = {
  referenceBackground: "#FAFAFA",
  text: "#18181B",
  muted: "#52525B",
  faint: "#52525B",
  border: "#71717A",
  accent: "#A34107",
  link: "#1D4ED8",
  success: "#166534",
  warning: "#8A5004",
  error: "#B91C1C",
  user: "#A34107",
  userBackground: "#ECECEF",
  warm: "#AD3A08",
  cool: "#0F766E",
  selection: { background: RGBA.fromHex("#D4D4D8"), foreground: RGBA.fromHex("#18181B") },
}

export const TERMINAL: Palette = {
  ...DARK,
  text: RGBA.defaultForeground(),
  muted: RGBA.fromIndex(8),
  faint: RGBA.fromIndex(8),
  border: RGBA.fromIndex(8),
  accent: RGBA.fromIndex(5),
  link: RGBA.fromIndex(4),
  success: RGBA.fromIndex(2),
  warning: RGBA.fromIndex(3),
  error: RGBA.fromIndex(1),
  user: RGBA.fromIndex(5),
  userBackground: RGBA.defaultBackground(),
  warm: RGBA.fromIndex(3),
  cool: RGBA.fromIndex(6),
  selection: { background: RGBA.fromHex("#93C5FD"), foreground: RGBA.fromHex("#18181B") },
}


function syntaxStyle(palette: Palette): SyntaxStyle {
  const color = (value: ColorInput) => {
    const parsed = parseColor(value)
    return { fg: parsed }
  }
  return SyntaxStyle.fromStyles({
    default: color(palette.text),
    keyword: { ...color(palette.accent), bold: true },
    string: color(palette.success),
    comment: { ...color(palette.muted), italic: true },
    number: color(palette.link),
    function: color(palette.warm),
    type: color(palette.cool),
    variable: color(palette.text),
    property: color(palette.link),
    "markup.heading": { ...color(palette.accent), bold: true },
    "markup.strong": { ...color(palette.text), bold: true },
    "markup.italic": { ...color(palette.muted), italic: true },
    "markup.link": { ...color(palette.link), underline: true },
    "markup.link.label": { ...color(palette.link), underline: true },
    "markup.link.url": { ...color(palette.link), underline: true },
    "markup.raw": color(palette.warm),
    conceal: color(palette.faint),
  })
}

export function composerSyntaxStyle(palette: Palette): SyntaxStyle {
  return SyntaxStyle.fromStyles({
    [IMAGE_PLACEHOLDER_STYLE]: { fg: parseColor(palette.accent), bold: true },
  })
}

export function transcriptTheme(palette: Palette, backgroundKnown: boolean): TranscriptTheme {
  return {
    text: palette.text,
    muted: palette.muted,
    error: palette.error,
    user: palette.user,
    userBackground: backgroundKnown ? palette.userBackground : null,
    border: palette.border,
    syntax: syntaxStyle(palette),
    diagramColors: {
      foreground: rgbToHex(parseColor(palette.text)),
      muted: rgbToHex(parseColor(palette.muted)),
      surface: rgbToHex(parseColor(palette.userBackground)),
      border: rgbToHex(parseColor(palette.border)),
      accent: rgbToHex(parseColor(palette.accent)),
    },
  }
}

export function commandMenuTheme(palette: Palette): CommandMenuTheme {
  return {
    text: palette.text,
    muted: palette.muted,
    border: palette.border,
    accent: palette.accent,
    warning: palette.warning,
    selectedBackground: palette.userBackground,
  }
}

export function runtimeControlsTheme(palette: Palette) {
  return {
    ...commandMenuTheme(palette),
    accent: palette.accent,
    faint: palette.faint,
  }
}

export function contextPanelTheme(palette: Palette): ContextPanelTheme {
  return {
    text: palette.text,
    border: palette.border,
    accent: palette.accent,
  }
}

export function configEditorTheme(palette: Palette): ConfigEditorTheme {
  return {
    text: palette.text,
    muted: palette.muted,
    faint: palette.faint,
    accent: palette.accent,
    success: palette.success,
    warning: palette.warning,
    error: palette.error,
    selectedBackground: palette.userBackground,
  }
}

export function usagePanelTheme(palette: Palette): UsagePanelTheme {
  return { ...palette, cached: palette.cool, selectedBackground: palette.userBackground }
}

export function diffViewerTheme(palette: Palette, backgroundKnown: boolean): DiffViewerTheme {
  const light = palette === LIGHT
  return {
    text: palette.text,
    muted: palette.muted,
    accent: palette.accent,
    success: palette.success,
    error: palette.error,
    addedBackground: backgroundKnown ? light ? "#E7F6EC" : "#142D22" : null,
    removedBackground: backgroundKnown ? light ? "#FCE8EA" : "#352024" : null,
    selectionBackground: palette.selection.background,
    selectionForeground: palette.selection.foreground,
    syntax: syntaxStyle(palette),
  }
}

export function queuePreviewTheme(palette: Palette): QueuePreviewTheme {
  return {
    accent: palette.accent,
    muted: palette.muted,
    faint: palette.faint,
  }
}

export function recoveryNoticeTheme(palette: Palette): RecoveryNoticeTheme {
  return {
    text: palette.text,
    muted: palette.muted,
    border: palette.border,
    accent: palette.accent,
    warning: palette.warning,
    error: palette.error,
  }
}

export function footerHintTheme(palette: Palette): FooterHintTheme {
  return {
    accent: palette.accent,
    muted: palette.muted,
  }
}

export class StatusShimmer {
  private paused?: { label: string; suffix: string; palette: Palette; text: StyledText }

  render(label: string, suffix: string, frame: number, palette: Palette): StyledText {
    const chars = Array.from(label)
    const position = frame % (chars.length + SHIMMER_PAUSE)
    const band = palette === TERMINAL ? TERMINAL_SHIMMER_BAND : SHIMMER_BAND - 1
    if (position < chars.length + band) return shimmerFrame(chars, suffix, position, palette)

    // OpenTUI skips redraws when the StyledText instance is unchanged.
    const last = this.paused
    if (last && last.label === label && last.suffix === suffix && last.palette === palette) return last.text
    const text = shimmerFrame(chars, suffix, position, palette)
    this.paused = { label, suffix, palette, text }
    return text
  }
}

function shimmerFrame(
  chars: string[],
  suffix: string,
  position: number,
  palette: Palette,
): StyledText {
  if (palette === TERMINAL) {
    const foreground = parseColor(palette.text)
    const chunks: TextChunk[] = chars.map((text, index) => ({
      __isChunk: true,
      text,
      fg: foreground,
      attributes: Math.abs(index - position) <= TERMINAL_SHIMMER_BAND
        ? TextAttributes.BOLD
        : 0,
    }))
    chunks.push({ __isChunk: true, text: suffix, fg: foreground })
    return new StyledText(chunks)
  }
  const base = parseColor(palette.muted).toInts()
  const highlight = parseColor(palette.accent).toInts()
  const chunks: TextChunk[] = chars.map((text, index) => {
    const distance = Math.abs(index - position)
    const intensity = distance > SHIMMER_BAND
      ? 0
      : (1 + Math.cos(Math.PI * distance / SHIMMER_BAND)) / 2
    return {
      __isChunk: true,
      text,
      fg: RGBA.fromInts(
        Math.round(base[0] + (highlight[0] - base[0]) * intensity),
        Math.round(base[1] + (highlight[1] - base[1]) * intensity),
        Math.round(base[2] + (highlight[2] - base[2]) * intensity),
      ),
    }
  })
  chunks.push({ __isChunk: true, text: suffix, fg: parseColor(palette.muted) })
  return new StyledText(chunks)
}
