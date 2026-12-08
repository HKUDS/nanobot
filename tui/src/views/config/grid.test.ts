import { describe, expect, test } from "bun:test"

import { configColumns, displayWidth, truncateCell } from "./grid"

describe("config grid alignment", () => {
  test("aligns ASCII, CJK, and emoji labels into identical value columns", () => {
    for (const width of [40, 64, 88, 120]) {
      const cases: Array<[string, string]> = [
        ["OpenAI", "Configured"],
        ["智谱清言 GLM", "Available"],
        ["🚀 Fast Model", "200k"],
        ["A very long configuration label that exceeds the column budget", "Enabled"],
      ]
      const valueCols = cases.map(([label, value]) => {
        const row = configColumns(label, value, width)
        expect(displayWidth(row)).toBeLessThanOrEqual(width)
        const idx = row.lastIndexOf(value)
        expect(idx).toBeGreaterThan(0)
        return displayWidth(row.slice(0, idx))
      })
      expect(new Set(valueCols).size).toBe(1)
    }
  })

  test("truncates graphemes cleanly without splitting wide characters", () => {
    expect(truncateCell("中文测试标题", 7)).toBe("中文测…")
    expect(displayWidth(truncateCell("中文测试标题", 7))).toBeLessThanOrEqual(7)
    expect(truncateCell("abc", 1)).toBe("…")
  })
})
