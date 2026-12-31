import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { commandPaletteCopy } from "../menus/command-palette-copy"
import { footerHintCopy, menuCopy } from "../platform/locale"
import { contextualFooterHints, footerTelemetry, readyFooter, type FooterMode } from "./footer-hints"

const theme = {
  accent: "#EF8E30",
  muted: "#A1A1AA",
}

const textOf = (styled: ReturnType<typeof contextualFooterHints>) =>
  styled.chunks.map(({ text }) => text).join("")

describe("footerHints", () => {
  const originalLocale = process.env.LC_ALL
  beforeAll(() => { process.env.LC_ALL = "en" })
  afterAll(() => {
    if (originalLocale === undefined) delete process.env.LC_ALL
    else process.env.LC_ALL = originalLocale
  })

  test("populates responsive localized hints in ready and active modes and formats context telemetry", () => {
    expect(textOf(contextualFooterHints("ready", 100, theme))).toBe("/help commands   /edit history   ctrl+c×2 exit")
    expect(textOf(contextualFooterHints("ready", 60, theme))).toBe("/help commands   /edit history")
    expect(textOf(contextualFooterHints("ready", 40, theme))).toBe("/help commands")
    expect(contextualFooterHints("ready", 30, theme).chunks).toHaveLength(0)

    expect(textOf(contextualFooterHints("active", 100, theme))).toBe("enter steer   tab queue   ctrl+c stop")
    expect(textOf(contextualFooterHints("active", 56, theme))).toBe("tab queue   ctrl+c stop")
    expect(textOf(contextualFooterHints("active", 40, theme))).toBe("ctrl+c stop")
    expect(contextualFooterHints("active", 30, theme).chunks).toHaveLength(0)

    const prev = process.env.LC_ALL
    try {
      process.env.LC_ALL = "zh_CN.UTF-8"
      expect(textOf(contextualFooterHints("ready", 100, theme))).toBe("/help 命令   /edit 编辑历史   ctrl+c×2 退出")
      expect(textOf(contextualFooterHints("active", 100, theme))).toBe("enter 插话   tab 排队   ctrl+c 停止")

      process.env.LC_ALL = "fr_FR.UTF-8"
      expect(textOf(contextualFooterHints("ready", 100, theme))).toBe("/help commandes   /edit historique   ctrl+c×2 quitter")
      expect(textOf(contextualFooterHints("active", 100, theme))).toBe("enter rediriger   tab file   ctrl+c arrêter")
    } finally {
      process.env.LC_ALL = prev
    }

    const measured = footerTelemetry(14_700, 128_000, theme)
    expect(textOf(measured)).toBe("11% context")
    expect(measured.chunks[0]?.fg?.toInts().slice(0, 3)).toEqual([239, 142, 48])

    const combined = readyFooter(88, 14_700, 128_000, theme)
    expect(textOf(combined)).toBe("/help commands   /edit history   11% context")
    expect(textOf(readyFooter(88, null, 128_000, theme))).toBe("/help commands   /edit history   ctrl+c×2 exit")
    expect(textOf(readyFooter(32, 14_700, 128_000, theme))).toBe("11% context")

    const clamped = footerTelemetry(220_000, 200_000, theme, "en")
    expect(textOf(clamped)).toBe("100% context")

    expect(footerTelemetry(null, 128_000, theme, "en").chunks).toHaveLength(0)
    expect(footerTelemetry(1000, null, theme, "en").chunks).toHaveLength(0)
    expect(footerTelemetry(1000, 0, theme, "en").chunks).toHaveLength(0)
  })

  test("localizes every interactive footer mode, context telemetry, and menu copy across supported locales", () => {
    const modes: FooterMode[] = [
      "runtime",
      "mention",
      "skill",
      "branch",
      "command",
      "session",
      "usage",
      "context",
      "recovery",
      "recovery-dismiss",
      "history",
    ]
    const supported = [
      "en", "zh-CN", "zh-TW", "fr", "ja", "ko", "es", "pt-BR",
      "vi", "id", "he", "ru", "sv", "lv", "pl",
    ] as const

    for (const locale of supported) {
      const copy = footerHintCopy(locale)
      const menu = menuCopy(locale)
      const palette = commandPaletteCopy(locale)
      expect(textOf(footerTelemetry(25_000, 100_000, theme, locale))).toBe(copy.contextUsage(25))
      expect(menu.page("1–5", 12)).toBeTruthy()
      expect(palette.empty).toBeTruthy()
      if (locale !== "en") {
        expect(copy.close).not.toBe("close")
        expect(copy.choose).not.toBe("choose")
        expect(copy.contextUsage(25)).not.toBe("25% context")
        expect(menu.noMatchingSessions).not.toBe("No matching sessions")
        expect(menu.branchAfterTurn(3)).not.toBe("After turn 3")
        expect(palette.empty).not.toBe("No matches")
      }
      for (const mode of modes) {
        const rendered = textOf(contextualFooterHints(mode, 100, theme, locale))
        expect(rendered.length).toBeGreaterThan(0)
        if (locale === "zh-CN") {
          for (const english of ["choose", "apply", "close", "insert", "filter", "branch", "complete", "open", "round", "scroll", "latest"]) {
            expect(rendered).not.toContain(english)
          }
        }
      }
    }

    expect(textOf(contextualFooterHints("ready", 60, theme, "zh-CN"))).toBe("/help 命令   /edit 编辑历史")
    expect(textOf(contextualFooterHints("active", 40, theme, "fr"))).toBe("ctrl+c arrêter")
    expect(textOf(contextualFooterHints("runtime", 100, theme, "zh-CN"))).toBe("←→ 切换   ↑↓/点击 选择   enter 应用   esc 关闭")
    expect(textOf(contextualFooterHints("runtime", 68, theme, "zh-CN"))).toBe("↑↓/点击 选择   enter 应用   esc 关闭")
    expect(textOf(contextualFooterHints("recovery", 100, theme, "zh-CN"))).toBe("ctrl+r 继续   ctrl+x 忽略")
    expect(textOf(contextualFooterHints("recovery-dismiss", 100, theme, "zh-CN"))).toBe("ctrl+x 忽略")
    expect(textOf(contextualFooterHints("usage", 100, theme, "zh-CN"))).toBe("←→ 轮次   esc 关闭")
    expect(textOf(contextualFooterHints("session", 100, theme, "fr"))).toBe("taper filtrer   ↑↓ choisir   enter ouvrir   esc fermer")
    expect(textOf(footerTelemetry(14_700, 128_000, theme, "zh-CN"))).toBe("11% 上下文")
  })

  test("matches supported controls for context, recovery, and runtime modes", () => {
    const textOf = (mode: Parameters<typeof contextualFooterHints>[0], width: number) => (
      contextualFooterHints(mode, width, theme).chunks.map(({ text }) => text).join("")
    )

    expect(textOf("context", 100)).toBe("esc close")
    expect(textOf("context", 100)).not.toContain("pgup/pgdn")
    expect(textOf("recovery", 100)).toBe("ctrl+r continue   ctrl+x dismiss")
    expect(textOf("recovery-dismiss", 100)).toBe("ctrl+x dismiss")
    expect(textOf("recovery-dismiss", 100)).not.toContain("continue")
    expect(textOf("runtime", 100)).toBe("←→ control   ↑↓/click choose   enter apply   esc close")
    expect(textOf("runtime", 68)).toBe("↑↓/click choose   enter apply   esc close")
  })
})
