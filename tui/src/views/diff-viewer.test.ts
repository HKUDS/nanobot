import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { RGBA, SyntaxStyle, type TextRenderable } from "@opentui/core"
import { MockTreeSitterClient, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"

import type { FileEditEvent } from "../client"
import { DiffViewer, type DiffViewerTheme, latestTurnFileEdits, mergeFileEdits } from "./diff-viewer"

function makeTheme(addedBackground: string, text = "#ECEDEE"): DiffViewerTheme {
  return {
    text,
    muted: "#A1A1AA",
    accent: "#EF8E30",
    success: "#22C55E",
    error: "#F87171",
    addedBackground,
    removedBackground: "#352024",
    selectionBackground: "#3F3F46",
    selectionForeground: text,
    syntax: SyntaxStyle.fromStyles({
      default: { fg: RGBA.fromHex(text) },
    }),
  }
}

const sampleEdit: FileEditEvent = {
  call_id: "edit-1",
  tool: "edit_file",
  path: "src/app.ts",
  status: "done",
  added: 1,
  deleted: 1,
  diff: {
    format: "unified",
    text: [
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,1 +1,1 @@",
      "-const oldValue = 1",
      "+const newValue = 2",
    ].join("\n"),
  },
}

describe("DiffViewer projection", () => {
  test("merges lifecycle frames into final unified patches and scopes diffs to the latest user turn", () => {
    const edits = mergeFileEdits(
      [{ call_id: "edit-1", tool: "edit_file", path: "src/app.ts", status: "editing" }],
      [{
        call_id: "edit-1",
        tool: "edit_file",
        path: "src/app.ts",
        status: "done",
        added: 2,
        deleted: 1,
        diff: { format: "unified", text: "--- a/src/app.ts\n+++ b/src/app.ts" },
      }],
    )
    expect(edits).toHaveLength(1)
    expect(edits[0]?.status).toBe("done")
    expect(edits[0]?.diff?.text).toContain("+++ b/src/app.ts")

    const oldEdit = {
      call_id: "old",
      tool: "edit_file",
      path: "old.ts",
      status: "done",
      diff: { format: "unified", text: "old" },
    }
    expect(latestTurnFileEdits([
      { role: "user", content: "edit the old file" },
      { role: "activity", content: "", fileEdits: [oldEdit] },
      { role: "assistant", content: "done" },
      { role: "user", content: "just explain it" },
      { role: "assistant", content: "explained" },
    ])).toEqual([])

    expect(latestTurnFileEdits([
      { role: "user", content: "edit the old file" },
      { role: "activity", content: "", fileEdits: [oldEdit] },
      { role: "assistant", content: "done" },
    ])).toEqual([oldEdit])
  })
})

describe("DiffViewer theme updates", () => {
  let setup: TestRendererSetup | undefined
  let viewer: DiffViewer | undefined

  afterEach(() => {
    if (setup && !setup.renderer.isDestroyed) setup.renderer.destroy()
    setup = undefined
    viewer?.destroy()
    viewer = undefined
  })

  test("skips rendering on setTheme() while hidden and renders when visible or re-shown", async () => {
    setup = await createTestRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
    viewer = new DiffViewer(
      setup.renderer,
      makeTheme("#142D22", "#ECEDEE"),
      new MockTreeSitterClient({ autoResolveTimeout: 0 }),
    )
    setup.renderer.root.add(viewer.root)

    const internals = viewer as unknown as {
      render(): void
      fileHeader: TextRenderable
      scroll: { getChildren(): Array<{ addedBg?: { toInts(): number[] } }> }
    }
    const renderSpy = spyOn(internals, "render")
    const initialFileHeader = internals.fileHeader.content

    viewer.setTheme(makeTheme("#E7F6EC", "#18181B"))
    expect(renderSpy).toHaveBeenCalledTimes(0)
    expect(internals.scroll.getChildren()).toHaveLength(0)
    expect(internals.fileHeader.content).toBe(initialFileHeader)
    await setup.renderer.idle()

    viewer.show([sampleEdit])
    await setup.renderOnce()
    expect(renderSpy).toHaveBeenCalledTimes(1)
    expect(internals.scroll.getChildren()[0]?.addedBg?.toInts().slice(0, 3)).toEqual([231, 246, 236])
    expect(setup.captureCharFrame()).toContain("const newValue = 2")

    viewer.setTheme(makeTheme("#142D22", "#ECEDEE"))
    await setup.renderOnce()
    expect(renderSpy).toHaveBeenCalledTimes(2)
    const visibleChild = internals.scroll.getChildren()[0]
    expect(visibleChild?.addedBg?.toInts().slice(0, 3)).toEqual([20, 45, 34])
    await setup.renderer.idle()

    viewer.hide()
    viewer.setTheme(makeTheme("#E7F6EC", "#18181B"))
    expect(renderSpy).toHaveBeenCalledTimes(2)
    expect(internals.scroll.getChildren()[0]).toBe(visibleChild)
    await setup.renderer.idle()

    viewer.show([sampleEdit])
    await setup.renderOnce()
    expect(renderSpy).toHaveBeenCalledTimes(3)
    expect(internals.scroll.getChildren()[0]?.addedBg?.toInts().slice(0, 3)).toEqual([231, 246, 236])
    expect(setup.captureCharFrame()).toContain("const newValue = 2")
  })

  test("scrolls unified diffs with up/down arrows and j/k alongside page navigation", async () => {
    setup = await createTestRenderer({ width: 80, height: 14, screenMode: "alternate-screen" })
    viewer = new DiffViewer(
      setup.renderer,
      makeTheme("#142D22", "#ECEDEE"),
      new MockTreeSitterClient({ autoResolveTimeout: 0 }),
    )
    setup.renderer.root.add(viewer.root)
    setup.renderer.keyInput.on("keypress", (key) => {
      viewer?.handleKey(key)
    })

    const longEdit: FileEditEvent = {
      call_id: "long-1",
      tool: "edit_file",
      path: "src/long.ts",
      status: "done",
      added: 40,
      deleted: 0,
      diff: {
        format: "unified",
        text: [
          "--- a/src/long.ts",
          "+++ b/src/long.ts",
          "@@ -0,0 +1,40 @@",
          ...Array.from({ length: 40 }, (_, index) => `+const line_${index + 1} = ${index + 1}`),
        ].join("\n"),
      },
    }
    viewer.show([longEdit, sampleEdit])
    viewer.resize(80)
    await setup.renderOnce()

    const scroll = (viewer as unknown as {
      scroll: { scrollTop: number; scrollHeight: number; height: number }
    }).scroll
    expect(scroll.scrollTop).toBe(0)
    expect(setup.captureCharFrame()).toContain("↑/↓ j/k pgup/pgdn scroll")

    setup.mockInput.pressArrow("down")
    await setup.renderOnce()
    expect(scroll.scrollTop).toBe(1)

    setup.mockInput.pressKey("j")
    await setup.renderOnce()
    expect(scroll.scrollTop).toBe(2)

    setup.mockInput.pressKey("k")
    await setup.renderOnce()
    expect(scroll.scrollTop).toBe(1)

    setup.mockInput.pressArrow("up")
    await setup.renderOnce()
    expect(scroll.scrollTop).toBe(0)

    setup.mockInput.pressKey("j")
    setup.mockInput.pressKey("j")
    await setup.renderOnce()
    expect(scroll.scrollTop).toBe(2)

    setup.mockInput.pressArrow("right")
    await setup.renderOnce()
    expect(scroll.scrollTop).toBe(0)
  })
})
