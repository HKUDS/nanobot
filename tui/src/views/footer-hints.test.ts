import { describe, expect, test } from "bun:test"

import { contextualFooterHints, footerTelemetry } from "./footer-hints"

const theme = {
  accent: "#EF8E30",
  muted: "#A1A1AA",
}

describe("footerHints", () => {
  test("omits passive hints, formats and clamps measured context telemetry, and ignores missing inputs", () => {
    expect(contextualFooterHints("ready", 100, theme).chunks).toHaveLength(0)
    expect(contextualFooterHints("active", 100, theme).chunks).toHaveLength(0)

    const measured = footerTelemetry(14_700, 128_000, theme)
    expect(measured.chunks.map(({ text }) => text).join("")).toBe("11% context")
    expect(measured.chunks[0]?.fg?.toInts().slice(0, 3)).toEqual([239, 142, 48])

    const clamped = footerTelemetry(220_000, 200_000, theme)
    expect(clamped.chunks.map(({ text }) => text).join("")).toBe("100% context")

    expect(footerTelemetry(null, 128_000, theme).chunks).toHaveLength(0)
    expect(footerTelemetry(1000, null, theme).chunks).toHaveLength(0)
    expect(footerTelemetry(1000, 0, theme).chunks).toHaveLength(0)
  })
})
