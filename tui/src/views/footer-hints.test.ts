import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { contextualFooterHints, footerTelemetry, readyFooter } from "./footer-hints"

const theme = {
  accent: "#EF8E30",
  muted: "#A1A1AA",
}

const textOf = (styled: { chunks: Array<{ text: string }> }) => styled.chunks.map(({ text }) => text).join("")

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

    const clamped = footerTelemetry(220_000, 200_000, theme)
    expect(textOf(clamped)).toBe("100% context")

    expect(footerTelemetry(null, 128_000, theme).chunks).toHaveLength(0)
    expect(footerTelemetry(1000, null, theme).chunks).toHaveLength(0)
    expect(footerTelemetry(1000, 0, theme).chunks).toHaveLength(0)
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
