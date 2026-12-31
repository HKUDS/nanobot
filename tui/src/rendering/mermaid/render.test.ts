import { describe, expect, spyOn, test } from "bun:test"
import { NativeImage } from "@opentui/core"
import * as childProcess from "node:child_process"
import { existsSync } from "node:fs"
import { DiagramLayouts, diagramLayoutKey } from "./cache"
import { macOSFonts } from "./macos-fonts"
import { renderDiagram } from "./render"
import { rasterDiagram } from "./raster"
import { diagramFrame } from "./geometry"
import { resolveDiagramSvg } from "./svg"
import { DiagramJobs } from "./jobs"
import { jsonLines } from "./protocol"
import { SOURCE_LIMIT, type DiagramInput, type DiagramLayout } from "./types"

const input: DiagramInput = {
  source: "graph TD\n A[中文：开始处理长标签] --> B{检查数据}\n B -->|通过| C[完成]",
  width: 800, scale: 2,
  fonts: process.platform === "darwin" ? undefined : {
    regular: { path: "C:/Windows/Fonts/msyh.ttc", postscriptName: "MicrosoftYaHei" },
    bold: { path: "C:/Windows/Fonts/msyhbd.ttc", postscriptName: "MicrosoftYaHei-Bold" },
    mono: { path: "C:/Windows/Fonts/consola.ttf", postscriptName: "Consolas" },
  },
  colors: { foreground: "#202020", muted: "#666666", surface: "#eeeeee", border: "#888888", accent: "#3366cc" },
}

const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`

test("enforces SVG policy, resolves nested CSS variables, and parses split UTF-8 worker records", async () => {
  for (const body of ['<image href="file:///secret.png"/>', '<script/>', '<foreignObject/>', '<path fill="url(https://example.org/image)"/>']) {
    expect(() => resolveDiagramSvg(svg(body), input, "sans-serif", "monospace")).toThrow()
  }

  const result = resolveDiagramSvg('<svg xmlns="http://www.w3.org/2000/svg" style="--_fg:var(--pele-fg,#111)"><text fill="var(--_fg)">Hello</text></svg>', input, "Microsoft YaHei", "Consolas")
  expect(result).toContain('fill="#202020"')
  expect(result).not.toContain("var(")

  const bytes = Buffer.from('{"label":"中文"}\n{"width":9}\n')
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(bytes.subarray(0, 11))
    controller.enqueue(bytes.subarray(11, 20))
    controller.enqueue(bytes.subarray(20))
    controller.close()
  } })
  const records = []
  for await (const record of jsonLines(stream, 100)) records.push(record)
  expect(records).toEqual([{ label: "中文" }, { width: 9 }])
})

test("keys layouts by visual inputs, bounds offscreen LRU with visible pins, and isolates resets", () => {
  const cacheInput: DiagramInput = {
    source: "graph TD\n A[中文] --> B", width: 800, scale: 1,
    colors: { foreground: "#111", muted: "#666", surface: "#eee", border: "#888", accent: "#36c" },
  }
  const layout = (text: string): DiagramLayout => ({ svg: `<svg>${text}</svg>`, width: 100, height: 50 })
  const key = diagramLayoutKey(cacheInput)
  const zoomed: DiagramInput = { ...cacheInput, scale: 4, viewport: { height: 720, cellWidth: 9, cellHeight: 24 } }
  expect(diagramLayoutKey(zoomed)).toBe(key)
  expect(diagramLayoutKey({ ...cacheInput, source: "graph TD\n B --> C" })).not.toBe(key)
  expect(diagramLayoutKey({ ...cacheInput, width: 799 })).not.toBe(key)
  expect(diagramLayoutKey({ ...cacheInput, colors: { ...cacheInput.colors, foreground: "#eee" } })).not.toBe(key)
  const font = { path: "font.ttf", postscriptName: "Font" }
  const withFonts = { ...cacheInput, fonts: { regular: font, bold: font, mono: font } }
  expect(diagramLayoutKey(withFonts)).not.toBe(key)
  expect(diagramLayoutKey({ ...withFonts, fonts: { ...withFonts.fonts, bold: { ...font, postscriptName: "Bold" } } })).not.toBe(diagramLayoutKey(withFonts))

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

test("macOS font lookup resolves faces and reports unavailable URLs or failed lookups as diagram errors", () => {
  const regular = { path: "/System/Library/Fonts/STHeiti Light.ttc", postscriptName: "STHeitiSC-Light" }
  const bold = { path: "/System/Library/Fonts/STHeiti Medium.ttc", postscriptName: "STHeitiSC-Medium" }
  const lookup = spyOn(childProcess, "execFileSync").mockReturnValue(JSON.stringify([regular, bold]))
  try {
    expect(macOSFonts()).toEqual({ regular, bold, mono: regular })
  } finally { lookup.mockRestore() }

  const missingPath = spyOn(childProcess, "execFileSync").mockReturnValue(JSON.stringify([
    { postscriptName: "STHeitiSC-Light" }, { postscriptName: "STHeitiSC-Medium" },
  ]))
  try {
    expect(macOSFonts).toThrow("check Heiti SC in macOS Font Book")
  } finally { missingPath.mockRestore() }

  const failed = spyOn(childProcess, "execFileSync").mockImplementation(() => { throw new Error("lookup timed out") })
  try {
    expect(macOSFonts).toThrow("check Heiti SC in macOS Font Book")
  } finally { failed.mockRestore() }
})

describe.skipIf(process.platform !== "darwin" && !existsSync(input.fonts!.regular.path))("Native raster integration", () => {
  test("renders flowcharts, sequence, C4, and mixed-italic diagrams to bounded PNGs with explicit errors", async () => {
    for (const source of [input.source, "sequenceDiagram\n participant A as 用户\n participant B as 服务\n A->>B: 长标签消息\n B-->>A: 完成"]) {
      const image = await renderDiagram({ ...input, source })
      expect(Array.from(image.png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
      expect(image.width).toBeGreaterThan(100)
      expect(image.width * image.height).toBeLessThanOrEqual(8_000_000)
      expect(image.layout.svg).not.toContain("<text")
      const native = NativeImage.decode(image.png)
      const again = rasterDiagram(image.layout, { width: image.width, height: image.height, x: 0, y: 0, viewWidth: image.layout.width, viewHeight: image.layout.height })
      const raster = NativeImage.decode(again.png)
      try {
        expect(native.info().hasAlpha).toBe(true)
        expect(native.raw().data[3]).toBe(0)
        expect(new Bun.CryptoHasher("sha256").update(native.raw().data).digest("hex"))
          .toBe(new Bun.CryptoHasher("sha256").update(raster.raw().data).digest("hex"))
      } finally { native.dispose(); raster.dispose() }
    }

    const sources = [
      'C4Container\n Person(user, "用户")\n Container(api, "API 服务", "TypeScript")\n Rel(user, api, "调用", "HTTPS")',
      'C4Component\n Component(api, "API 服务", "TypeScript")\n Component(db, "数据库", "SQL")\n Rel(api, db, "查询", "SQL")',
      'C4Deployment\n Deployment_Node(server, "服务器") {\n Container(api, "API 服务", "TypeScript")\n }\n Deployment_Node(data, "数据层") {\n ContainerDb(db, "数据库", "SQL")\n }\n Rel(api, db, "查询", "SQL")',
      'flowchart LR\n A["`**执行任务**\n调用 *模型与工具*`"] --> B["`***保存记录***`"]',
    ]
    for (const source of sources) {
      const image = await renderDiagram({ ...input, source, scale: 1 })
      expect(image.png.byteLength).toBeGreaterThan(100)
      const native = NativeImage.decode(image.png)
      try { expect(native.info().hasAlpha).toBe(true) } finally { native.dispose() }
    }
    const plain = await renderDiagram({ ...input, source: 'flowchart LR\n A["`模型与工具`"]', scale: 1 })
    const italic = await renderDiagram({ ...input, source: 'flowchart LR\n A["`*模型与工具*`"]', scale: 1 })
    expect([italic.width, italic.height]).toEqual([plain.width, plain.height])
    expect(new Bun.CryptoHasher("sha256").update(italic.png).digest("hex"))
      .not.toBe(new Bun.CryptoHasher("sha256").update(plain.png).digest("hex"))

    await expect(renderDiagram({ ...input, source: "x".repeat(SOURCE_LIMIT + 1) })).rejects.toThrow("limit")
    await expect(renderDiagram({ ...input, source: "graph TD\n A -->" })).rejects.toThrow()
  })

  test("inline raster preserves natural size/padding and zoom rasterizes the vector viewport", async () => {
    const natural = await renderDiagram({ ...input, width: 1400, scale: 1 })
    const cellWidth = 9, cellHeight = 18
    const preview = await renderDiagram({ ...input, width: 1404, scale: 1, viewport: { height: 432, cellWidth, cellHeight } })
    expect(preview.width).toBeLessThanOrEqual(natural.width + cellWidth)
    expect(preview.height).toBeLessThanOrEqual(natural.height + cellHeight)
    expect(preview.width % cellWidth).toBe(0)
    expect(preview.height % cellHeight).toBe(0)
    const narrow = await renderDiagram({ ...input, width: 360, scale: 1, viewport: { height: 216, cellWidth, cellHeight } })
    expect(narrow.width).toBeLessThanOrEqual(360)
    expect(narrow.height).toBeLessThanOrEqual(216)

    const asset = await renderDiagram({ ...input, scale: 1 })
    const viewport = { width: 648, height: 432, cellWidth: 9, cellHeight: 18 }
    const fit = diagramFrame(asset.layout, viewport)
    const zoomed = diagramFrame(asset.layout, viewport, 4, 0.5, 1)
    expect(zoomed.viewWidth / zoomed.width).toBeCloseTo(fit.viewWidth / fit.width / 4)
    expect(zoomed.y).toBeGreaterThan(0)
    const image = await rasterDiagram(asset.layout, zoomed)
    expect(image.width).toBe(zoomed.width)
    expect(image.height).toBe(zoomed.height)
    expect(image.width % 9).toBe(0)
    expect(image.height % 18).toBe(0)
  })

  test("shared worker lifecycle respects multiple owners and isolates cancelled jobs", async () => {
    const spawn = spyOn(Bun, "spawn")
    const jobs = new DiagramJobs()
    try {
      const releasePreview = jobs.retainWorker()
      const signal = new AbortController().signal
      const batch = [jobs.render(input, signal), jobs.render({ ...input, source: "sequenceDiagram\n A->>B: 中文消息" }, signal)]
      const [first] = await Promise.all(batch)
      const releaseViewer = jobs.retainWorker()
      releasePreview()
      const frame = diagramFrame(first!.layout, { width: 648, height: 432, cellWidth: 9, cellHeight: 18 }, 2)
      expect((await jobs.raster(first!.layout, frame, signal)).width).toBe(frame.width)
      expect((await jobs.raster(first!.layout, frame, signal)).width).toBe(frame.width)
      expect(spawn).toHaveBeenCalledTimes(1)
      const child = spawn.mock.results[0]!.value as Bun.Subprocess
      expect(child.killed).toBe(false)
      releaseViewer()
      expect(Number.isInteger(await child.exited)).toBe(true)
      expect(child.killed).toBe(true)
    } finally { jobs.dispose(); spawn.mockRestore() }

    const cancelJobs = new DiagramJobs()
    try {
      const cancel = new AbortController()
      const first = cancelJobs.render(input, cancel.signal)
      const second = cancelJobs.render(input, new AbortController().signal)
      cancel.abort()
      await expect(first).rejects.toThrow("cancelled")
      expect((await second).png.byteLength).toBeGreaterThan(100)
    } finally { cancelJobs.dispose() }
  }, 20_000)
})
