import { expect, test } from "bun:test"
import { DiagramLayouts, diagramLayoutKey } from "./cache"
import type { DiagramInput, DiagramLayout } from "./types"

const input: DiagramInput = {
  source: "graph TD\n A[中文] --> B", width: 800, scale: 1,
  colors: { foreground: "#111", muted: "#666", surface: "#eee", border: "#888", accent: "#36c" },
}
const layout = (text: string): DiagramLayout => ({ svg: `<svg>${text}</svg>`, width: 100, height: 50 })

test("keys layouts by visual inputs, bounds offscreen LRU with visible pins, and isolates resets", () => {
  // Layout identity key
  const key = diagramLayoutKey(input)
  const zoomed: DiagramInput = { ...input, scale: 4, viewport: { height: 720, cellWidth: 9, cellHeight: 24 } }
  expect(diagramLayoutKey(zoomed)).toBe(key)
  expect(diagramLayoutKey({ ...input, source: "graph TD\n B --> C" })).not.toBe(key)
  expect(diagramLayoutKey({ ...input, width: 799 })).not.toBe(key)
  expect(diagramLayoutKey({ ...input, colors: { ...input.colors, foreground: "#eee" } })).not.toBe(key)
  const font = { path: "font.ttf", postscriptName: "Font" }
  const withFonts = { ...input, fonts: { regular: font, bold: font, mono: font } }
  expect(diagramLayoutKey(withFonts)).not.toBe(key)
  expect(diagramLayoutKey({ ...withFonts, fonts: { ...withFonts.fonts, bold: { ...font, postscriptName: "Bold" } } })).not.toBe(diagramLayoutKey(withFonts))

  // Bounded offscreen LRU and visible pin protection
  const first = layout("first"), second = layout("second"), third = layout("third")
  const bounded = new DiagramLayouts(Buffer.byteLength(first.svg) + Buffer.byteLength(second.svg))
  const a = bounded.store("a", first), b = bounded.store("b", second)
  expect(() => bounded.store("c", third)).toThrow("Visible diagram layout limit")
  a.release()
  b.release()
  const returned = bounded.acquire("a")!
  expect(returned.layout).toBe(first)
  returned.release()
  const c = bounded.store("c", third)
  expect(bounded.acquire("b")).toBeNull()
  const pinned = bounded.acquire("a")!
  expect(pinned.layout).toBe(first)
  expect(bounded.retainedBytes).toBe(Buffer.byteLength(first.svg) + Buffer.byteLength(third.svg))
  pinned.release()
  pinned.release()
  c.release()

  // Reset isolation
  const resettable = new DiagramLayouts()
  const old = resettable.store("diagram", layout("old"))
  old.release()
  resettable.clear()
  const current = resettable.store("diagram", layout("new"))
  old.release()
  expect(resettable.acquire("diagram")!.layout).toBe(current.layout)
  expect(resettable.retainedBytes).toBe(Buffer.byteLength(current.layout.svg))
  current.release()
  resettable.clear()
  expect(resettable.retainedBytes).toBe(0)
  expect(resettable.acquire("diagram")).toBeNull()
})
