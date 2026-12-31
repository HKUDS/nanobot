import { afterEach, describe, expect, test } from "bun:test"
import { StyledText, TextareaRenderable, TextAttributes, TextRenderable } from "@opentui/core"
import { MockTreeSitterClient, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"
import { NanobotTui } from "./app"
import type { MessageOptions, SkillCandidate, SlashCommand } from "../client"
import type { ClipboardImageReader } from "../composer/clipboard-image"
import { options, client, mount, waitUntil, occurrences } from "./test-support"
import { LOCAL_COMMANDS } from "./commands"
import type { CommandMenu } from "../menus/command-menu"
import type { Transcript } from "../rendering/transcript"

describe("NanobotTui composer", () => {
  let setup: TestRendererSetup | undefined

  function resetRenderer() {
    if (setup && !setup.renderer.isDestroyed) setup.renderer.destroy()
    setup = undefined
  }
  afterEach(resetRenderer)

  const createRenderer = async (rendererOptions: Parameters<typeof createTestRenderer>[0]) => {
    resetRenderer()
    setup = await createTestRenderer(rendererOptions)
    return setup
  }

  test("handles IME commit, post-Enter typing, keypad/Shift/Ctrl+J newlines, and placeholder toggling", async () => {
    {
      const sent: string[] = []
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s, sent)
      app.accept({ event: "attached", chat_id: "chat" })
      await Bun.sleep(1)
      const composer = (app as unknown as { composer: TextareaRenderable }).composer

      composer.setText("你")
      composer.submit()
      setTimeout(() => composer.setText("你好"), 0)
      await waitUntil(() => sent.length > 0)

      expect(sent).toEqual(["你好"])
    }

    {
      const sent: string[] = []
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s, sent)
      app.accept({ event: "attached", chat_id: "chat" })
      await Bun.sleep(1)
      const composer = (app as unknown as { composer: TextareaRenderable }).composer

      composer.setText("first")
      s.mockInput.pressEnter()
      for (const key of "next") s.mockInput.pressKey(key)
      await waitUntil(() => sent.length > 0)

      expect(sent).toEqual(["first"])
      expect(composer.plainText).toBe("next")
    }

    {
      const sent: string[] = []
      const s = await createRenderer({
        width: 72,
        height: 20,
        screenMode: "alternate-screen",
        kittyKeyboard: true,
      })
      const app = mount(s, sent)
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)
      const composer = (app as unknown as { composer: TextareaRenderable }).composer

      await s.mockInput.typeText("11111")
      await s.mockInput.pressKeys(["\u001b[57414u"])
      await waitUntil(() => sent.length === 1)
      expect(sent).toEqual(["11111"])

      app.accept({ event: "turn_end", chat_id: "chat" })
      for (const modifier of [2, 3, 5]) {
        composer.setText("first")
        composer.cursorOffset = 5
        await s.mockInput.pressKeys([`\u001b[57414;${modifier}u`])
        await s.mockInput.typeText("second")
        expect(composer.plainText).toBe("first\nsecond")
        expect(sent).toEqual(["11111"])
      }
    }

    {
      const sent: string[] = []
      const s = await createRenderer({
        width: 72,
        height: 20,
        screenMode: "alternate-screen",
        kittyKeyboard: true,
      })
      const app = mount(s, sent)
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)
      const ui = app as unknown as {
        composer: TextareaRenderable
        composerFrame: { height: number }
      }

      await s.mockInput.typeText("first")
      s.mockInput.pressEnter({ shift: true })
      await s.mockInput.typeText("second")
      s.mockInput.pressKey("j", { ctrl: true })
      await s.mockInput.typeText("third")
      await s.flush()

      expect(ui.composer.plainText).toBe("first\nsecond\nthird")
      expect(sent).toEqual([])
      expect(ui.composerFrame.height).toBeGreaterThanOrEqual(3)
    }

    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s)
      const composer = (app as unknown as { composer: TextareaRenderable }).composer
      await s.renderOnce()
      expect(s.captureCharFrame()).toContain("Ask nanobot anything")

      s.mockInput.typeText("bu")
      await s.flush()
      const frame = s.captureCharFrame()

      expect(composer.plainText).toBe("bu")
      expect(composer.placeholder).toBeNull()
      expect(frame).toContain("bu")
      expect(frame).not.toContain("Ask nanobot anything")
      expect(frame).not.toContain("buAsk nanobot anything")

      s.mockInput.pressBackspace()
      s.mockInput.pressBackspace()
      await s.flush()
      expect(composer.placeholder).toBe("Ask nanobot anything")
      expect(s.captureCharFrame()).toContain("Ask nanobot anything")
    }
  })

  test("inspects pasted native file paths, preserves surrounding edits, handles cancellation, and enforces limits", async () => {
    {
      const s = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
      const transport = client()
      transport.inspectAttachment = async (path) => {
        if (path.includes("missing")) throw new Error("file not found")
        return { path, name: "my clip.mp4", size: 6, kind: "video", mime: "video/mp4", url: "/api/media/sig/path" }
      }
      const sentOptions: MessageOptions[] = []
      transport.sendAttachments = async (_content, options) => {
        sentOptions.push(options)
        if (sentOptions.length === 1) throw new Error("source unavailable")
        return "accepted"
      }
      const app = NanobotTui.mount(s.renderer, options, transport, new MockTreeSitterClient({ autoResolveTimeout: 0 }))
      app.accept({ event: "attached", chat_id: "chat" })
      const ui = app as unknown as { ready: boolean; composer: TextareaRenderable; status: { plainText: string } }
      await waitUntil(() => ui.ready)
      await s.mockInput.pasteBracketedText('"/project/my clip.mp4"')
      await waitUntil(() => ui.composer.plainText.includes("[Video #1: my clip.mp4]"))
      ui.composer.submit()
      await waitUntil(() => ui.status.plainText.includes("source unavailable"))
      expect(ui.composer.plainText).toContain("[Video #1: my clip.mp4]")
      expect(sentOptions[0]?.media).toEqual([{ path: "/project/my clip.mp4", name: "my clip.mp4" }])
      ui.composer.submit()
      await waitUntil(() => ui.composer.plainText === "")
      await s.mockInput.pasteBracketedText("./missing.mp4")
      await waitUntil(() => ui.status.plainText.includes("file not found"))
      expect(ui.composer.plainText).toBe("./missing.mp4")
    }

    for (const prepend of [false, true]) {
      const s = await createRenderer({ width: 100, height: 24, screenMode: "alternate-screen" })
      const transport = client()
      let complete!: (file: Awaited<ReturnType<typeof transport.inspectAttachment>>) => void
      transport.inspectAttachment = () => new Promise((resolve) => { complete = resolve })
      const sent: Array<{ content: string; options: MessageOptions }> = []
      transport.sendAttachments = async (content, options) => { sent.push({ content, options }); return "accepted" }
      const app = NanobotTui.mount(s.renderer, options, transport, new MockTreeSitterClient({ autoResolveTimeout: 0 }))
      app.accept({ event: "attached", chat_id: "chat" })
      const ui = app as unknown as { ready: boolean; composer: TextareaRenderable; pathInspectionPending: boolean }
      await waitUntil(() => ui.ready)
      const path = "/project/image.png"
      await s.mockInput.pasteBracketedText(path)
      if (prepend) ui.composer.cursorOffset = 0
      await s.mockInput.typeText(prepend ? "请看 " : " describe it")
      complete({ path, name: "image.png", size: 6, kind: "image", mime: "image/png", url: "/api/media/sig/path" })
      await waitUntil(() => !ui.pathInspectionPending)
      expect(ui.composer.plainText).toContain("[Image #1: image.png]")
      ui.composer.submit()
      await waitUntil(() => sent.length === 1)
      expect(sent[0]?.content).toBe(prepend ? "请看 [Image #1: image.png]" : "[Image #1: image.png] describe it")
      expect(sent[0]?.options.media).toEqual([{ path, name: "image.png" }])
    }

    {
      const s = await createRenderer({ width: 100, height: 24, screenMode: "alternate-screen" })
      const transport = client()
      let complete!: (file: Awaited<ReturnType<typeof transport.inspectAttachment>>) => void
      transport.inspectAttachment = () => new Promise((resolve) => { complete = resolve })
      const app = NanobotTui.mount(s.renderer, options, transport, new MockTreeSitterClient({ autoResolveTimeout: 0 }))
      app.accept({ event: "attached", chat_id: "chat" })
      const ui = app as unknown as { ready: boolean; composer: TextareaRenderable; pathInspectionPending: boolean; status: { plainText: string }; draft: { imageCount: number } }
      await waitUntil(() => ui.ready)
      await s.mockInput.pasteBracketedText("/project/image.png")
      ui.composer.setText("/project/other.png")
      complete({ path: "/project/image.png", name: "image.png", size: 6, kind: "image", mime: "image/png", url: "/api/media/sig/path" })
      await waitUntil(() => !ui.pathInspectionPending)
      expect(ui.draft.imageCount).toBe(0)
      expect(ui.composer.plainText).toBe("/project/other.png")
      expect(ui.status.plainText).not.toContain("Checking local attachment")
    }

    {
      const s = await createRenderer({ width: 100, height: 24, screenMode: "alternate-screen" })
      const transport = client()
      transport.inspectAttachment = async (path) => ({
        path, name: path.split("/").at(-1)!, size: 6, url: "/api/media/sig/path",
        kind: path.endsWith("mp4") ? "video" : "file",
        mime: path.endsWith("mp4") ? "video/mp4" : "text/plain",
      })
      const sentOptions: MessageOptions[] = []
      transport.sendAttachments = async (_content, options) => { sentOptions.push(options); return "accepted" }
      const app = NanobotTui.mount(s.renderer, options, transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }), undefined,
        { read: async () => ({ kind: "image", mimeType: "image/png", dataUrl: "data:image/png;base64,eA==" }), dispose: async () => {} })
      app.accept({ event: "attached", chat_id: "chat" })
      const ui = app as unknown as { ready: boolean; pathInspectionPending: boolean; composer: TextareaRenderable; draft: { imageCount: number }; status: { plainText: string } }
      await waitUntil(() => ui.ready)
      for (const [index, name] of ["clip.mp4", "one.txt", "two.txt", "three.txt"].entries()) {
        await s.mockInput.pasteBracketedText(`/project/${name}`)
        await waitUntil(() => !ui.pathInspectionPending)
        expect(ui.draft.imageCount, `${name}: ${ui.composer.plainText}; ${ui.status.plainText}`).toBe(index + 1)
      }
      const beforeResize = ui.composer.plainText
      for (const width of [140, 40, 100]) {
        s.resize(width, 30)
        await s.flush()
        expect(ui.composer.plainText).toBe(beforeResize)
        expect(ui.draft.imageCount).toBe(4)
      }
      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.draft.imageCount === 5)
      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.status.plainText.includes("4 images or files"))
      expect(ui.draft.imageCount).toBe(5)
      ui.composer.submit()
      await waitUntil(() => sentOptions.length === 1)
      expect(sentOptions[0]?.media).toHaveLength(5)
      expect(sentOptions[0]?.media?.filter((item) => item.path)).toHaveLength(4)
      expect(sentOptions[0]?.media?.at(-1)?.data_url).toBe("data:image/png;base64,eA==")
      await waitUntil(() => ui.composer.plainText === "")
    }
  })

  test("compacts large pastes and retains image drafts until acceptance and across upload failure", async () => {
    {
      const sent: string[] = []
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s, sent)
      app.accept({ event: "attached", chat_id: "chat" })
      await Bun.sleep(1)
      const ui = app as unknown as {
        composer: TextareaRenderable
        status: { plainText: string }
      }
      const pasted = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n")

      await s.mockInput.pasteBracketedText(pasted)
      await s.flush()
      expect(ui.composer.plainText).toBe("[Pasted 12 lines] ")
      expect(ui.status.plainText).toContain("Pasted 12 lines")

      ui.composer.submit()
      await waitUntil(() => sent.length === 1)
      expect(sent).toEqual([pasted])
      expect(ui.composer.plainText).toBe("")
    }

    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const transport = client()
      let rejectSend: (error: Error) => void = () => {}
      let resolveSend: (turnId: string) => void = () => {}
      let attempts = 0
      transport.sendAttachments = () => {
        attempts++
        return new Promise<string>((resolve, reject) => { resolveSend = resolve; rejectSend = reject })
      }
      const app = NanobotTui.mount(s.renderer, options, transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }), undefined,
        { read: async () => ({ kind: "image", mimeType: "image/png", dataUrl: "data:image/png;base64,eA==" }), dispose: async () => {} })
      app.accept({ event: "attached", chat_id: "chat" })
      const ui = app as unknown as { ready: boolean; composer: TextareaRenderable; draft: { imageCount: number }; status: { plainText: string } }
      await waitUntil(() => ui.ready)
      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.draft.imageCount === 1)
      ui.composer.submit()
      await waitUntil(() => attempts === 1)
      expect(ui.composer.plainText).toContain("[Image #1]")
      rejectSend(new Error("Upload failed (401)"))
      await waitUntil(() => ui.status.plainText.includes("401"))
      expect(ui.draft.imageCount).toBe(1)
      expect(ui.composer.plainText).toContain("[Image #1]")
      ui.composer.submit()
      await waitUntil(() => attempts === 2)
      resolveSend("accepted-image")
      await waitUntil(() => ui.composer.plainText === "")
      expect(ui.draft.imageCount).toBe(0)
    }
  })

  test("manages clipboard image placeholders, atomic cursor/deletion, active-turn errors, command guards, and destroy cleanup", async () => {
    {
      const sent: string[] = []
      const sentOptions: MessageOptions[] = []
      let disposed = false
      const clipboard: ClipboardImageReader = {
        read: async () => ({
          kind: "image",
          mimeType: "image/png",
          dataUrl: "data:image/png;base64,AAEC/w==",
        }),
        dispose: async () => { disposed = true },
      }
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const transport = client(sent, [], [], sentOptions)
      const recordSend = transport.send
      transport.send = (content, messageOptions) => {
        recordSend(content, messageOptions)
        return `image-turn-${sent.length}`
      }
      const app = NanobotTui.mount(
        s.renderer,
        options,
        transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
        undefined,
        clipboard,
      )
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)
      const ui = app as unknown as {
        composer: TextareaRenderable
        draft: { imageCount: number }
        promptHistory: string[]
        status: { plainText: string }
        transcript: {
          userRows: Map<unknown, { renderable: TextRenderable }>
        }
      }

      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "[Image #1] ")
      expect(ui.status.plainText).toContain("Pasted Image #1")
      const placeholderStyle = ui.composer.syntaxStyle?.getStyle("image.placeholder")
      expect(placeholderStyle?.bold).toBeTrue()
      expect(placeholderStyle?.fg?.intent).toBe("indexed")
      const placeholderStyleId = ui.composer.syntaxStyle?.getStyleId("image.placeholder")
      if (placeholderStyleId === null || placeholderStyleId === undefined) {
        throw new Error("image placeholder style was not registered")
      }
      expect(ui.composer.getLineHighlights(0)).toEqual([{
        start: 0,
        end: 10,
        styleId: placeholderStyleId,
        priority: 100,
        hlRef: 0,
      }])
      ui.composer.setText("")
      await waitUntil(() => ui.draft.imageCount === 0)
      expect(ui.composer.getLineHighlights(0)).toEqual([])

      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "[Image #1] ")
      await s.mockInput.typeText("[Image #1]")
      ui.composer.submit()
      await waitUntil(() => ui.status.plainText.includes("Duplicate image placeholder"))
      expect(sent).toEqual([])
      ui.composer.setText("[Image #1]")
      ui.composer.submit()
      await waitUntil(() => sent.length === 1)
      expect(sent).toEqual([""])
      expect(ui.promptHistory).toEqual([])
      expect(sentOptions[0]?.media).toEqual([{
        data_url: "data:image/png;base64,AAEC/w==",
        name: "clipboard-image-1.png",
      }])
      expect(sentOptions[0]).not.toHaveProperty("displayContent")
      await s.flush()
      const frame = s.captureCharFrame()
      expect(frame).toContain("[Image #1]")
      expect(frame).not.toContain("clipboard-image-1.png")
      const userContent = [...ui.transcript.userRows.values()].at(-1)?.renderable.content
      expect(userContent).toBeInstanceOf(StyledText)
      const imageChunk = (userContent as StyledText).chunks.find(({ text }) => text === "[Image #1]")
      expect(imageChunk?.attributes).toBe(TextAttributes.BOLD)
      expect(imageChunk?.fg?.intent).toBe("indexed")

      await s.mockInput.typeText("这是什么？ ")
      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "这是什么？ [Image #1] ")
      s.mockInput.pressTab()
      expect(ui.status.plainText).toContain("Attachments cannot be queued")
      expect(ui.composer.plainText).toBe("这是什么？ [Image #1] ")
      ui.composer.submit()
      await waitUntil(() => sent.length === 2)
      expect(sent[1]).toBe("这是什么？")
      expect(sentOptions[1]?.media).toHaveLength(1)
      expect(sentOptions[1]).not.toHaveProperty("displayContent")
      await s.flush()
      expect(s.captureCharFrame()).toContain("这是什么？ [Image #1]")

      s.renderer.destroy()
      expect(disposed).toBeTrue()
    }

    {
      const clipboard: ClipboardImageReader = {
        read: async () => ({
          kind: "image",
          mimeType: "image/png",
          dataUrl: "data:image/png;base64,AAEC/w==",
        }),
        dispose: async () => undefined,
      }
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        options,
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
        undefined,
        clipboard,
      )
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)
      const ui = app as unknown as {
        composer: TextareaRenderable
        draft: { imageCount: number }
        status: { plainText: string }
      }

      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "[Image #1] ")
      await s.flush()
      await s.mockMouse.click(ui.composer.x + 5, ui.composer.y)
      expect(ui.composer.cursorOffset > 0 && ui.composer.cursorOffset < 10).toBeFalse()
      ui.composer.cursorOffset = 0
      s.mockInput.pressArrow("right")
      await waitUntil(() => ui.composer.cursorOffset === 10)
      s.mockInput.pressArrow("left")
      await waitUntil(() => ui.composer.cursorOffset === 0)

      s.mockInput.pressArrow("right", { shift: true })
      await waitUntil(() => ui.composer.cursorOffset === 10)
      await s.mockInput.typeText("replacement")
      await waitUntil(() => ui.draft.imageCount === 0)
      expect(ui.composer.plainText).toContain("replacement")
      expect(ui.composer.plainText).not.toContain("Image #1")

      ui.composer.setText("")
      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "[Image #1] ")
      ui.composer.cursorOffset = 10
      s.mockInput.pressArrow("left", { shift: true })
      await waitUntil(() => ui.composer.cursorOffset === 0)
      await s.mockInput.typeText("replacement")
      await waitUntil(() => ui.draft.imageCount === 0)
      expect(ui.composer.plainText).toContain("replacement")
      expect(ui.composer.plainText).not.toContain("Image #1")

      ui.composer.setText("")
      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "[Image #1] ")
      ui.composer.cursorOffset = 0
      s.mockInput.pressKey("DELETE")
      await waitUntil(() => ui.draft.imageCount === 0)
      expect(ui.composer.plainText.trim()).toBe("")
      expect(ui.status.plainText).toContain("Removed Image #1")

      ui.composer.setText("")
      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "[Image #1] ")
      ui.composer.cursorOffset = 10
      s.mockInput.pressBackspace()
      await waitUntil(() => ui.draft.imageCount === 0)
      expect(ui.composer.plainText.trim()).toBe("")

      ui.composer.setText("")
      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "[Image #1] ")
      ui.composer.setText("Image #1] ")
      await waitUntil(() => ui.draft.imageCount === 0)
      expect(ui.composer.plainText.trim()).toBe("")
    }

    {
      const sent: string[] = []
      let mode: "text" | "empty" = "text"
      const clipboard: ClipboardImageReader = {
        read: async () => {
          if (mode === "text") return { kind: "text", text: "请检查 ∑x_i = π 🚀" }
          throw new Error("Clipboard is empty")
        },
        dispose: async () => undefined,
      }
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        options,
        client(sent),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
        undefined,
        clipboard,
      )
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)
      const ui = app as unknown as {
        composer: TextareaRenderable
        status: { plainText: string }
        transcript: Transcript
      }
      const transcriptRowsBefore = ui.transcript.root.getChildren().length

      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "请检查 ∑x_i = π 🚀")
      expect(ui.status.plainText).toBe("Ready")
      expect(ui.transcript.root.getChildren()).toHaveLength(transcriptRowsBefore)
      await s.flush()
      expect(s.captureCharFrame()).not.toContain("×")

      ui.composer.setText("start")
      ui.composer.submit()
      await waitUntil(() => sent.length === 1)
      const rowsAfterSubmit = ui.transcript.root.getChildren().length

      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "请检查 ∑x_i = π 🚀")
      expect(ui.transcript.root.getChildren()).toHaveLength(rowsAfterSubmit)

      mode = "empty"
      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.status.plainText.includes("Clipboard is empty"))
      await Bun.sleep(100)
      await s.flush()
      expect(s.captureCharFrame()).toContain("Clipboard is empty")
      expect(s.captureCharFrame()).not.toContain("×")
      expect(ui.transcript.root.getChildren()).toHaveLength(rowsAfterSubmit)
    }

    {
      const sent: string[] = []
      const clipboard: ClipboardImageReader = {
        read: async () => ({
          kind: "image",
          mimeType: "image/png",
          dataUrl: "data:image/png;base64,AAEC/w==",
        }),
        dispose: async () => undefined,
      }
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        options,
        client(sent),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
        undefined,
        clipboard,
      )
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)
      const ui = app as unknown as {
        composer: TextareaRenderable
        status: { plainText: string }
        commandMenu: { setCommands(commands: SlashCommand[]): void }
      }
      ui.commandMenu.setCommands([{
        command: "/model",
        title: "Model",
        description: "Show or switch model presets",
        argHint: "[preset]",
        lifecycle: "side_channel",
        acceptsArgs: true,
      }])

      await s.mockInput.typeText("/model ")
      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "/model [Image #1] ")
      ui.composer.submit()
      await waitUntil(() => ui.status.plainText.includes("Remove attachments before running a command."))

      expect(sent).toEqual([])
      expect(ui.composer.plainText).toBe("/model [Image #1] ")
    }

    {
      let resolveRead: ((image: {
        kind: "image"
        mimeType: "image/png"
        dataUrl: string
      }) => void) | undefined
      let disposed = false
      const clipboard: ClipboardImageReader = {
        read: () => new Promise((resolve) => { resolveRead = resolve }),
        dispose: async () => { disposed = true },
      }
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        options,
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
        undefined,
        clipboard,
      )
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)

      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => resolveRead !== undefined)
      s.renderer.destroy()
      resolveRead?.({ kind: "image", mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" })
      await Bun.sleep(10)
      expect(disposed).toBeTrue()
    }

    {
      const sent: string[] = []
      const sentOptions: MessageOptions[] = []
      const transport = client(sent, [], [], sentOptions)
      transport.inspectAttachment = async (path) => ({
        path,
        name: "chart.png",
        size: 6,
        kind: "image",
        mime: "image/png",
        url: "/api/media/sig/chart",
      })
      const clipboard: ClipboardImageReader = {
        read: async () => ({
          kind: "image",
          mimeType: "image/png",
          dataUrl: "data:image/png;base64,AAEC/w==",
        }),
        dispose: async () => undefined,
      }
      const s = await createRenderer({
        width: 88,
        height: 24,
        screenMode: "alternate-screen",
        exitOnCtrlC: false,
      })
      const app = NanobotTui.mount(
        s.renderer,
        options,
        transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
        undefined,
        clipboard,
      )
      app.accept({ event: "attached", chat_id: "chat" })
      const ui = app as unknown as {
        ready: boolean
        composer: TextareaRenderable
        draft: { imageCount: number }
        pathInspectionPending: boolean
      }
      await waitUntil(() => ui.ready)

      ui.composer.setText("initial turn")
      ui.composer.submit()
      await waitUntil(() => sent.length === 1)

      ui.composer.setText("queued follow-up")
      s.mockInput.pressTab()
      await waitUntil(() => ui.composer.plainText === "")

      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.composer.plainText === "[Image #1] ")
      await s.mockInput.typeText("check screenshot")

      s.mockInput.pressArrow("up", { meta: true })
      expect(ui.composer.plainText).toBe("queued follow-up\n\n[Image #1] check screenshot")
      expect(ui.draft.imageCount).toBe(1)
      expect(ui.composer.getLineHighlights(2)).toHaveLength(1)

      ui.composer.submit()
      await waitUntil(() => sent.length === 2)
      expect(sent[1]).toBe("queued follow-up\n\n check screenshot")
      expect(sentOptions[1]?.media).toEqual([{
        data_url: "data:image/png;base64,AAEC/w==",
        name: "clipboard-image-1.png",
      }])

      ui.composer.setText("queued before stop")
      s.mockInput.pressTab()
      await waitUntil(() => ui.composer.plainText === "")

      s.mockInput.pressKey("v", { ctrl: true })
      await waitUntil(() => ui.draft.imageCount === 1)
      await s.mockInput.pasteBracketedText("/project/chart.png")
      await waitUntil(() => !ui.pathInspectionPending && ui.draft.imageCount === 2)
      expect(ui.composer.plainText).toBe("[Image #1] [Image #2: chart.png]")

      s.mockInput.pressCtrlC()
      await waitUntil(() => sent.at(-1) === "/stop")
      expect(ui.composer.plainText).toBe("[Image #1] [Image #2: chart.png]\n\nqueued before stop")
      expect(ui.draft.imageCount).toBe(2)
      expect(ui.composer.getLineHighlights(0)).toHaveLength(2)

      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "turn", outcome: "cancelled" })
      ui.composer.submit()
      await waitUntil(() => sent.length === 4)
      expect(sent[3]).toBe("[Image #2: chart.png]\n\nqueued before stop")
      expect(sentOptions[3]?.media).toEqual([
        { data_url: "data:image/png;base64,AAEC/w==", name: "clipboard-image-1.png" },
        { path: "/project/chart.png", name: "chart.png" },
      ])
    }
  })

  test("submits running goals, steers with Enter, queues with Tab, restores with Alt+Up, and reconciles remote/simultaneous turns", async () => {
    for (const key of ["enter", "tab"] as const) {
      const sent: string[] = []
      const s = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
      const transport = client(sent)
      transport.send = (content) => {
        sent.push(content)
        return sent.length === 1 ? "active" : "followup"
      }
      const app = NanobotTui.mount(
        s.renderer, options, transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      app.accept({ event: "attached", chat_id: "chat" })
      const ui = app as unknown as {
        ready: boolean
        activeTurnId: string | null
        composer: TextareaRenderable
        commandMenu: { setCommands(commands: SlashCommand[]): void }
        queuePreview: { root: { visible: boolean } }
      }
      await waitUntil(() => ui.ready)
      ui.commandMenu.setCommands([{
        command: "/goal",
        title: "Goal",
        description: "Start sustained work",
        argHint: "<goal>",
        lifecycle: "agent_turn_with_args",
        acceptsArgs: true,
      }])
      ui.composer.setText("Discuss the migration plan")
      s.mockInput.pressEnter()
      await waitUntil(() => sent.length === 1)
      await waitUntil(() => ui.activeTurnId === "active")

      const goal = "/goal implement the plan we discussed"
      ui.composer.setText(goal)
      if (key === "enter") s.mockInput.pressEnter()
      else s.mockInput.pressTab()
      await waitUntil(() => ui.composer.plainText === "")

      expect(sent).toEqual(key === "enter" ? ["Discuss the migration plan", goal] : ["Discuss the migration plan"])
      expect(ui.activeTurnId).toBe("active")
      expect(ui.queuePreview.root.visible).toBe(key === "tab")
      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "active" })
      await waitUntil(() => sent.length === 2)
      expect(sent).toEqual(["Discuss the migration plan", goal])
      expect(ui.queuePreview.root.visible).toBeFalse()
    }

    {
      const sent: string[] = []
      const sentOptions: MessageOptions[] = []
      const s = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        options,
        client(sent, [], [], sentOptions),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      app.accept({ event: "attached", chat_id: "chat" })
      const ui = app as unknown as {
        ready: boolean
        composer: TextareaRenderable
        mentionCandidates: Array<Record<string, unknown>>
        queuePreview: { root: { visible: boolean } }
        status: { plainText: string }
      }
      await waitUntil(() => ui.ready)
      ui.mentionCandidates = [{
        kind: "cli",
        name: "github",
        displayName: "GitHub",
        description: "CLI",
      }]

      ui.composer.setText("first")
      ui.composer.submit()
      await waitUntil(() => sent.length === 1)
      expect(ui.composer.placeholder).toBe("Enter send now  Tab send next")

      ui.composer.setText("one more detail")
      await s.flush()
      expect(ui.composer.placeholder).toBeNull()

      ui.composer.setText("ask @github next")
      ui.composer.submit()
      await waitUntil(() => sent.length === 2)
      expect(ui.status.plainText).toMatch(/^Thinking\s+\d+s/u)
      expect(ui.composer.placeholder).toBe("Enter send now  Tab send next")
      expect(sentOptions[1]).toEqual({
        cliApps: [{ name: "github" }],
        mcpPresets: [],
        sessionMentions: [],
      })

      ui.composer.setText("after this turn")
      s.mockInput.pressTab()
      await waitUntil(() => ui.composer.plainText === "")
      expect(sent).toHaveLength(2)
      expect(ui.queuePreview.root.visible).toBeTrue()

      s.mockInput.pressArrow("up", { meta: true })
      expect(ui.composer.plainText).toBe("after this turn")
      expect(ui.queuePreview.root.visible).toBeFalse()
      s.mockInput.pressTab()
      await waitUntil(() => ui.composer.plainText === "")

      app.accept({
        event: "error",
        chat_id: "chat",
        turn_id: "failed-steering",
        reason: "steering rejected",
      })
      expect((app as unknown as { activeTurn: boolean }).activeTurn).toBeTrue()

      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => ui.ready)
      app.accept({ event: "goal_status", chat_id: "chat", status: "running", turn_id: "turn" })
      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "turn" })
      await waitUntil(() => sent.length === 3)
      expect(sent[2]).toBe("after this turn")
      expect(ui.queuePreview.root.visible).toBeFalse()
      app.accept({ event: "goal_status", chat_id: "chat", status: "idle", turn_id: "prior" })
      expect((app as unknown as { activeTurn: boolean }).activeTurn).toBeTrue()
    }

    {
      const s = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)

      const first = {
        event: "user_message" as const,
        chat_id: "chat",
        text: "hello from terminal A",
        turn_id: "remote-turn",
        active_turn_id: "remote-turn",
        starts_turn: true,
        started_at: 1_700_000_000,
        media_urls: [{
          kind: "file" as const,
          url: "/api/media/sig/report",
          name: "report.pdf",
        }],
      }
      app.accept(first)
      app.accept(first)
      app.accept({
        event: "user_message",
        chat_id: "chat",
        text: "one more remote detail",
        turn_id: "remote-steer",
        active_turn_id: "remote-turn",
        starts_turn: false,
        media_urls: [{
          kind: "image",
          url: "/api/media/sig/image",
          name: "clipboard-image-2.png",
        }],
      })
      await s.flush()

      const state = app as unknown as { activeTurn: boolean; activeTurnId: string | null }
      const frame = s.captureCharFrame()
      expect(occurrences(frame, "hello from terminal A")).toBe(1)
      expect(occurrences(frame, "Attachments: report.pdf")).toBe(1)
      expect(occurrences(frame, "one more remote detail")).toBe(1)
      expect(occurrences(frame, "[Image #2]")).toBe(1)
      expect(frame).toContain("one more remote detail [Image #2]")
      expect(frame).not.toContain("clipboard-image-2.png")
      expect(state.activeTurn).toBeTrue()
      expect(state.activeTurnId).toBe("remote-turn")

      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "remote-turn" })
      expect(state.activeTurn).toBeFalse()
    }

    {
      const sent: string[] = []
      const s = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
      const app = mount(s, sent)
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)

      const ui = app as unknown as {
        composer: TextareaRenderable
        activeTurn: boolean
        activeTurnId: string | null
      }
      ui.composer.setText("submitted from terminal B")
      ui.composer.submit()
      await waitUntil(() => sent.length === 1)
      expect(ui.activeTurnId).toBe("turn")

      app.accept({
        event: "message_accepted",
        chat_id: "chat",
        turn_id: "turn",
        active_turn_id: "terminal-a-turn",
        starts_turn: false,
        started_at: 1_700_000_000,
      })

      expect(ui.activeTurn).toBeTrue()
      expect(ui.activeTurnId).toBe("terminal-a-turn")
    }
  })

  test("recalls prompt history without breaking wrapped movement and completes slash commands and skills", async () => {
    {
      const sent: string[] = []
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s, sent)
      app.accept({ event: "attached", chat_id: "chat" })
      await Bun.sleep(1)
      const composer = (app as unknown as { composer: TextareaRenderable }).composer
      for (const [index, value] of ["first prompt", "second prompt"].entries()) {
        composer.setText(value)
        composer.submit()
        await waitUntil(() => sent.length === index + 1)
        app.accept({ event: "turn_end", chat_id: "chat" })
      }

      s.mockInput.pressArrow("up")
      expect(composer.plainText).toBe("second prompt")
      s.mockInput.pressArrow("up")
      expect(composer.plainText).toBe("first prompt")
      s.mockInput.pressArrow("down")
      expect(composer.plainText).toBe("first prompt")
      s.mockInput.pressArrow("down")
      expect(composer.plainText).toBe("second prompt")
      s.mockInput.pressArrow("down")
      expect(composer.plainText).toBe("")

      s.resize(36, 20)
      const wrapped = "这是一段会在狭窄输入框中自动换行而不是显式换行的中文内容"
      composer.setText(wrapped)
      composer.cursorOffset = wrapped.length
      await s.renderOnce()
      expect(composer.virtualLineCount).toBeGreaterThan(1)

      s.mockInput.pressArrow("up")
      expect(composer.plainText).toBe(wrapped)
    }

    {
      const s = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
      const sent: string[] = []
      const app = mount(s, sent)
      const ui = app as unknown as {
        composer: TextareaRenderable
        commandMenu: {
          visible: boolean
          setCommands(commands: SlashCommand[]): void
        }
      }
      ui.commandMenu.setCommands([{
        command: "/inspect",
        title: "History",
        description: "Inspect a session",
        argHint: "[n]",
        lifecycle: "side_channel",
        acceptsArgs: true,
      }])

      await s.mockInput.typeText("/h")
      expect(ui.commandMenu.visible).toBe(true)
      s.mockInput.pressTab()

      expect(ui.composer.plainText).toBe("/inspect ")
      expect(ui.commandMenu.visible).toBe(false)
      expect(sent).toEqual([])
    }

    for (const key of ["enter", "tab"] as const) {
      const s = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
      const sent: string[] = []
      const app = mount(s, sent)
      app.accept({ event: "attached", chat_id: "chat" })
      const ui = app as unknown as {
        ready: boolean
        composer: TextareaRenderable
        commandMenu: CommandMenu
      }
      await waitUntil(() => ui.ready)
      ui.commandMenu.setCommands([{
        command: "/model",
        title: "Switch model preset",
        description: "Show or switch the active model preset.",
        argHint: "[preset]",
        lifecycle: "side_channel",
        acceptsArgs: true,
      }], LOCAL_COMMANDS)

      await s.mockInput.typeText("/se")
      await s.renderOnce()
      expect(s.captureCharFrame()).toContain("› /sessions")
      if (key === "enter") s.mockInput.pressEnter()
      else s.mockInput.pressTab()
      await waitUntil(() => ui.composer.plainText !== "/se")

      expect(ui.composer.plainText).toBe("/sessions")
      expect(sent).toEqual([])
    }

    {
      const s = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
      const sent: string[] = []
      const app = mount(s, sent)
      const ui = app as unknown as {
        ready: boolean
        composer: TextareaRenderable
        skillCandidates: SkillCandidate[]
        skillMenu: { visible: boolean }
      }
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => ui.ready)
      ui.skillCandidates = [
        { name: "simplify", description: "Simplify code" },
        { name: "verify", description: "Verify public behavior" },
      ]

      await s.mockInput.typeText("$")
      expect(ui.skillMenu.visible).toBe(true)
      s.mockInput.pressArrow("down")
      s.mockInput.pressEnter()
      await waitUntil(() => ui.composer.plainText === "$verify ")
      expect(ui.skillMenu.visible).toBe(false)
      expect(sent).toEqual([])

      ui.composer.setText("")
      await s.mockInput.typeText("please $sim")
      expect(ui.skillMenu.visible).toBe(true)
      s.mockInput.pressTab()
      expect(ui.composer.plainText).toBe("please $simplify ")
      expect(ui.skillMenu.visible).toBe(false)

      ui.composer.setText("")
      await s.mockInput.typeText("$")
      expect(ui.skillMenu.visible).toBe(true)
      s.mockInput.pressEscape()
      await waitUntil(() => !ui.skillMenu.visible)
      expect(ui.skillMenu.visible).toBe(false)
      expect(ui.composer.plainText).toBe("$")

      ui.composer.setText("")
      await s.mockInput.typeText("请用 $ver")
      expect(ui.skillMenu.visible).toBe(true)
      s.mockInput.pressTab()
      expect(ui.composer.plainText).toBe("请用 $verify ")
      await s.mockInput.typeText("now")
      expect(ui.composer.plainText).toBe("请用 $verify now")

      ui.composer.setText("use $verify later")
      ui.composer.cursorOffset = 8
      await waitUntil(() => ui.skillMenu.visible)
      ui.composer.cursorOffset = ui.composer.plainText.length
      await waitUntil(() => !ui.skillMenu.visible)

      ui.composer.setText("")
      await s.mockInput.typeText("$missing")
      expect(ui.skillMenu.visible).toBe(true)
      ui.composer.submit()
      await waitUntil(() => sent.length === 1)
      expect(sent).toEqual(["$missing"])
      expect(ui.skillMenu.visible).toBe(false)
    }

    {
      const s = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
      const sent: string[] = []
      const app = mount(s, sent)
      const ui = app as unknown as {
        ready: boolean
        composer: TextareaRenderable
        skillCandidates: SkillCandidate[]
        skillMenu: { visible: boolean }
        queuePreview: { root: { visible: boolean } }
      }
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => ui.ready)
      ui.skillCandidates = [{
        name: "verify",
        description: "Verify public behavior",
      }]

      ui.composer.setText("start an active turn")
      ui.composer.submit()
      await waitUntil(() => sent.length === 1)

      await s.mockInput.typeText("$missing")
      expect(ui.skillMenu.visible).toBe(true)
      s.mockInput.pressTab()

      expect(ui.composer.plainText).toBe("$missing")
      expect(ui.skillMenu.visible).toBe(false)
      expect(ui.queuePreview.root.visible).toBe(false)

      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "turn" })
      await Bun.sleep(1)
      expect(sent).toEqual(["start an active turn"])
    }

    {
      const sent: string[] = []
      const forks: Array<{ source: string; before: number; title?: string }> = []
      const original = globalThis.fetch
      globalThis.fetch = Object.assign(() => Promise.resolve(new Response(JSON.stringify({
        schemaVersion: 3,
        projection: "events",
        events: [
          { event: "user_message", chat_id: "chat", starts_turn: true, text: "first question", turn_id: "u1" },
          { event: "stream_end", chat_id: "chat", text: "first reply", turn_id: "u1" },
          { event: "user_message", chat_id: "chat", starts_turn: true, text: "second question", turn_id: "u2" },
          { event: "stream_end", chat_id: "chat", text: "second reply", turn_id: "u2" },
        ],
        page: { has_more_before: false },
      }))), { preconnect: original.preconnect })
      const s = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, apiUrl: "http://nanobot.test", apiToken: "secret" },
        client(sent, [], [], [], forks),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      app.accept({ event: "attached", chat_id: "chat" })
      const ui = app as unknown as {
        ready: boolean
        composer: TextareaRenderable
        commandMenu: { visible: boolean; root: { getChildren(): unknown[] } }
        mentionCandidates: Array<{ kind: "cli"; name: string; displayName: string; description: string }>
        mentionMenu: { visible: boolean; root: { getChildren(): unknown[] } }
        skillCandidates: SkillCandidate[]
        skillMenu: { visible: boolean; root: { getChildren(): unknown[] } }
        branchMenu: { visible: boolean; root: { getChildren(): unknown[] } }
      }

      try {
        await waitUntil(() => ui.ready)
        ui.mentionCandidates = [
          { kind: "cli", name: "github", displayName: "GitHub", description: "CLI" },
          { kind: "cli", name: "linear", displayName: "Linear", description: "CLI" },
        ]
        ui.skillCandidates = [
          { name: "simplify", description: "Simplify code" },
          { name: "verify", description: "Verify public behavior" },
        ]

        await s.mockInput.typeText("/se")
        await s.flush()
        expect(ui.commandMenu.visible).toBe(true)
        const commandRows = ui.commandMenu.root.getChildren() as TextRenderable[]
        const sessionsRow = commandRows.find((row) => row.plainText.includes("/sessions"))
        if (!sessionsRow) throw new Error("/sessions row was not rendered")
        ui.composer.blur()
        await s.mockMouse.click(sessionsRow.x + 2, sessionsRow.y)
        expect(ui.composer.plainText).toBe("/sessions")
        expect(ui.commandMenu.visible).toBe(false)
        expect(ui.composer.focused).toBe(true)

        ui.composer.setText("")
        await s.mockInput.typeText("ask @")
        await s.flush()
        expect(ui.mentionMenu.visible).toBe(true)
        const mentionRows = ui.mentionMenu.root.getChildren() as TextRenderable[]
        const linearRow = mentionRows.find((row) => row.plainText.includes("@linear"))
        if (!linearRow) throw new Error("@linear row was not rendered")
        ui.composer.blur()
        await s.mockMouse.click(linearRow.x + 2, linearRow.y)
        expect(ui.composer.plainText).toBe("ask @linear ")
        expect(ui.mentionMenu.visible).toBe(false)
        expect(ui.composer.focused).toBe(true)

        ui.composer.setText("")
        await s.mockInput.typeText("run $")
        await s.flush()
        expect(ui.skillMenu.visible).toBe(true)
        const skillRows = ui.skillMenu.root.getChildren() as TextRenderable[]
        const verifyRow = skillRows.find((row) => row.plainText.includes("$verify"))
        if (!verifyRow) throw new Error("$verify row was not rendered")
        ui.composer.blur()
        await s.mockMouse.click(verifyRow.x + 2, verifyRow.y)
        expect(ui.composer.plainText).toBe("run $verify ")
        expect(ui.skillMenu.visible).toBe(false)
        expect(ui.composer.focused).toBe(true)

        ui.composer.setText("/branch")
        ui.composer.submit()
        await waitUntil(() => ui.branchMenu.visible)
        await s.flush()
        const branchRows = ui.branchMenu.root.getChildren() as TextRenderable[]
        const secondBranch = branchRows.find((row) => row.plainText.includes("second reply"))
        if (!secondBranch) throw new Error("branch row was not rendered")
        ui.composer.blur()
        await s.mockMouse.click(secondBranch.x + 2, secondBranch.y)
        await waitUntil(() => forks.length === 1)
        expect(forks[0]).toMatchObject({ source: "chat", before: 2 })
        expect(ui.branchMenu.visible).toBe(false)
        expect(ui.composer.focused).toBe(true)
      } finally {
        globalThis.fetch = original
      }
    }
  })

  test("runs bang commands through the gateway and copies their literal output without steering the agent", async () => {
    const s = await createRenderer({ width: 100, height: 32, screenMode: "alternate-screen" })
    const sent: string[] = []
    const sentOptions: MessageOptions[] = []
    const app = NanobotTui.mount(
      s.renderer,
      options,
      client(sent, [], [], sentOptions),
      new MockTreeSitterClient({ autoResolveTimeout: 0 }),
    )
    app.accept({ event: "attached", chat_id: "chat" })
    const ui = app as unknown as {
      ready: boolean; composer: TextareaRenderable; activeTurn: boolean; transcript: Transcript
    }
    await waitUntil(() => ui.ready)

    app.accept({ event: "goal_status", chat_id: "chat", status: "running" })
    ui.composer.setText("!pwd")
    ui.composer.submit()

    await waitUntil(() => sent.length === 1)
    expect(sent).toEqual(["!pwd"])
    expect(sentOptions).toEqual([{ userShell: true }])
    expect(ui.activeTurn).toBe(true)

    const output = [
      "  __pycache__ `ticks` ``` ````",
      "![image](image.png) <b>HTML</b>",
      "\\(x_1^2\\)",
      "```mermaid",
      "graph TD; A --> B",
      "```",
      "",
    ].join("\n")
    app.accept({ event: "message", chat_id: "chat", text: output, render_as: "text", turn_id: "turn" })
    await s.flush()
    const text = ui.transcript.root.getChildren().flatMap((row) => row.getChildren())
      .find((child) => child instanceof TextRenderable && child.plainText === output)
    expect(text).toBeInstanceOf(TextRenderable)
    expect(s.captureCharFrame()).toContain("![image](image.png) <b>HTML</b>")
    expect(s.captureCharFrame()).toContain("\\(x_1^2\\)")
    expect(s.captureCharFrame()).toContain("```mermaid")
    expect(ui.activeTurn).toBe(true)

    let copied = ""
    s.renderer.copyToClipboardOSC52 = (value) => { copied = value; return true }
    if (!(text instanceof TextRenderable)) throw new Error("missing literal shell output")
    await s.mockMouse.drag(text.screenX, text.screenY, text.screenX, text.screenY + text.height - 1)
    expect(s.renderer.getSelection()?.getSelectedText()).toBe(output)
    s.mockInput.pressCtrlC()
    await waitUntil(() => copied.length > 0)
    expect(copied).toBe(output)
  })
})
