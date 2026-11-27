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

  afterEach(() => {
    if (setup && !setup.renderer.isDestroyed) setup.renderer.destroy()
    setup = undefined
  })

  const createRenderer = (rendererOptions: Parameters<typeof createTestRenderer>[0]) => (
    createTestRenderer(rendererOptions)
  )
  test("waits for an IME commit before reading the submitted text", async () => {
    const sent: string[] = []
    setup = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
    const app = mount(setup, sent)
    app.accept({ event: "attached", chat_id: "chat" })
    await Bun.sleep(1)
    const composer = (app as unknown as { composer: TextareaRenderable }).composer

    composer.setText("你")
    composer.submit()
    setTimeout(() => composer.setText("你好"), 0)
    await waitUntil(() => sent.length > 0)

    expect(sent).toEqual(["你好"])
  })

  test("keeps input typed immediately after Enter in the next draft", async () => {
    const sent: string[] = []
    setup = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
    const app = mount(setup, sent)
    app.accept({ event: "attached", chat_id: "chat" })
    await Bun.sleep(1)
    const composer = (app as unknown as { composer: TextareaRenderable }).composer

    composer.setText("first")
    setup.mockInput.pressEnter()
    for (const key of "next") setup.mockInput.pressKey(key)
    await waitUntil(() => sent.length > 0)

    expect(sent).toEqual(["first"])
    expect(composer.plainText).toBe("next")
  })

  test("submits with keypad Enter and keeps its modified forms as newlines", async () => {
    const sent: string[] = []
    setup = await createRenderer({
      width: 72,
      height: 20,
      screenMode: "alternate-screen",
      kittyKeyboard: true,
    })
    const app = mount(setup, sent)
    app.accept({ event: "attached", chat_id: "chat" })
    await waitUntil(() => (app as unknown as { ready: boolean }).ready)
    const composer = (app as unknown as { composer: TextareaRenderable }).composer

    await setup.mockInput.typeText("11111")
    await setup.mockInput.pressKeys(["\u001b[57414u"])
    await waitUntil(() => sent.length === 1)
    expect(sent).toEqual(["11111"])

    app.accept({ event: "turn_end", chat_id: "chat" })
    for (const modifier of [2, 3, 5]) {
      composer.setText("first")
      composer.cursorOffset = 5
      await setup.mockInput.pressKeys([`\u001b[57414;${modifier}u`])
      await setup.mockInput.typeText("second")
      expect(composer.plainText).toBe("first\nsecond")
      expect(sent).toEqual(["11111"])
    }
  })

  test("inserts newlines with Shift+Enter and the universal Ctrl+J fallback", async () => {
    const sent: string[] = []
    setup = await createRenderer({
      width: 72,
      height: 20,
      screenMode: "alternate-screen",
      kittyKeyboard: true,
    })
    const app = mount(setup, sent)
    app.accept({ event: "attached", chat_id: "chat" })
    await waitUntil(() => (app as unknown as { ready: boolean }).ready)
    const ui = app as unknown as {
      composer: TextareaRenderable
      composerFrame: { height: number }
    }

    await setup.mockInput.typeText("first")
    setup.mockInput.pressEnter({ shift: true })
    await setup.mockInput.typeText("second")
    setup.mockInput.pressKey("j", { ctrl: true })
    await setup.mockInput.typeText("third")
    await setup.flush()

    expect(ui.composer.plainText).toBe("first\nsecond\nthird")
    expect(sent).toEqual([])
    expect(ui.composerFrame.height).toBeGreaterThanOrEqual(3)
  })

  test("clears the placeholder on the first typed character", async () => {
    setup = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
    const app = mount(setup)
    const composer = (app as unknown as { composer: TextareaRenderable }).composer
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("Ask nanobot anything")

    setup.mockInput.typeText("bu")
    await setup.flush()
    const frame = setup.captureCharFrame()

    expect(composer.plainText).toBe("bu")
    expect(composer.placeholder).toBeNull()
    expect(frame).toContain("bu")
    expect(frame).not.toContain("Ask nanobot anything")
    expect(frame).not.toContain("buAsk nanobot anything")

    setup.mockInput.pressBackspace()
    setup.mockInput.pressBackspace()
    await setup.flush()
    expect(composer.placeholder).toBe("Ask nanobot anything")
    expect(setup.captureCharFrame()).toContain("Ask nanobot anything")
  })

  test("turns a confirmed pasted video path into a removable reference and retains failed sends", async () => {
    setup = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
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
    const app = NanobotTui.mount(setup.renderer, options, transport, new MockTreeSitterClient({ autoResolveTimeout: 0 }))
    app.accept({ event: "attached", chat_id: "chat" })
    const ui = app as unknown as { ready: boolean; composer: TextareaRenderable; status: { plainText: string } }
    await waitUntil(() => ui.ready)
    await setup.mockInput.pasteBracketedText('"/project/my clip.mp4"')
    await waitUntil(() => ui.composer.plainText.includes("[Video #1: my clip.mp4]"))
    ui.composer.submit()
    await waitUntil(() => ui.status.plainText.includes("source unavailable"))
    expect(ui.composer.plainText).toContain("[Video #1: my clip.mp4]")
    expect(sentOptions[0]?.media).toEqual([{ path: "/project/my clip.mp4", name: "my clip.mp4" }])
    ui.composer.submit()
    await waitUntil(() => ui.composer.plainText === "")
    await setup.mockInput.pasteBracketedText("./missing.mp4")
    await waitUntil(() => ui.status.plainText.includes("file not found"))
    expect(ui.composer.plainText).toBe("./missing.mp4")
  })

  test.each([false, true])("preserves text %s while a native pasted path is checked", async (prepend) => {
    setup = await createRenderer({ width: 100, height: 24, screenMode: "alternate-screen" })
    const transport = client()
    let complete!: (file: Awaited<ReturnType<typeof transport.inspectAttachment>>) => void
    transport.inspectAttachment = () => new Promise((resolve) => { complete = resolve })
    const sent: Array<{ content: string; options: MessageOptions }> = []
    transport.sendAttachments = async (content, options) => { sent.push({ content, options }); return "accepted" }
    const app = NanobotTui.mount(setup.renderer, options, transport, new MockTreeSitterClient({ autoResolveTimeout: 0 }))
    app.accept({ event: "attached", chat_id: "chat" })
    const ui = app as unknown as { ready: boolean; composer: TextareaRenderable; pathInspectionPending: boolean }
    await waitUntil(() => ui.ready)
    const path = "/project/image.png"
    await setup.mockInput.pasteBracketedText(path)
    if (prepend) ui.composer.cursorOffset = 0
    await setup.mockInput.typeText(prepend ? "请看 " : " describe it")
    complete({ path, name: "image.png", size: 6, kind: "image", mime: "image/png", url: "/api/media/sig/path" })
    await waitUntil(() => !ui.pathInspectionPending)
    expect(ui.composer.plainText).toContain("[Image #1: image.png]")
    ui.composer.submit()
    await waitUntil(() => sent.length === 1)
    expect(sent[0]?.content).toBe(prepend ? "请看 [Image #1: image.png]" : "[Image #1: image.png] describe it")
    expect(sent[0]?.options.media).toEqual([{ path, name: "image.png" }])
  })

  test("cancels an edited native path and clears checking status without losing the text", async () => {
    setup = await createRenderer({ width: 100, height: 24, screenMode: "alternate-screen" })
    const transport = client()
    let complete!: (file: Awaited<ReturnType<typeof transport.inspectAttachment>>) => void
    transport.inspectAttachment = () => new Promise((resolve) => { complete = resolve })
    const app = NanobotTui.mount(setup.renderer, options, transport, new MockTreeSitterClient({ autoResolveTimeout: 0 }))
    app.accept({ event: "attached", chat_id: "chat" })
    const ui = app as unknown as { ready: boolean; composer: TextareaRenderable; pathInspectionPending: boolean; status: { plainText: string }; draft: { imageCount: number } }
    await waitUntil(() => ui.ready)
    await setup.mockInput.pasteBracketedText("/project/image.png")
    ui.composer.setText("/project/other.png")
    complete({ path: "/project/image.png", name: "image.png", size: 6, kind: "image", mime: "image/png", url: "/api/media/sig/path" })
    await waitUntil(() => !ui.pathInspectionPending)
    expect(ui.draft.imageCount).toBe(0)
    expect(ui.composer.plainText).toBe("/project/other.png")
    expect(ui.status.plainText).not.toContain("Checking local attachment")
  })

  test("allows one referenced video plus four non-video attachments including a clipboard image", async () => {
    setup = await createRenderer({ width: 100, height: 24, screenMode: "alternate-screen" })
    const transport = client()
    transport.inspectAttachment = async (path) => ({
      path, name: path.split("/").at(-1)!, size: 6, url: "/api/media/sig/path",
      kind: path.endsWith("mp4") ? "video" : "file",
      mime: path.endsWith("mp4") ? "video/mp4" : "text/plain",
    })
    const sentOptions: MessageOptions[] = []
    transport.sendAttachments = async (_content, options) => { sentOptions.push(options); return "accepted" }
    const app = NanobotTui.mount(setup.renderer, options, transport,
      new MockTreeSitterClient({ autoResolveTimeout: 0 }), undefined,
      { read: async () => ({ mimeType: "image/png", dataUrl: "data:image/png;base64,eA==" }), dispose: async () => {} })
    app.accept({ event: "attached", chat_id: "chat" })
    const ui = app as unknown as { ready: boolean; pathInspectionPending: boolean; composer: TextareaRenderable; draft: { imageCount: number }; status: { plainText: string } }
    await waitUntil(() => ui.ready)
    for (const [index, name] of ["clip.mp4", "one.txt", "two.txt", "three.txt"].entries()) {
      await setup.mockInput.pasteBracketedText(`/project/${name}`)
      await waitUntil(() => !ui.pathInspectionPending)
      expect(ui.draft.imageCount, `${name}: ${ui.composer.plainText}; ${ui.status.plainText}`).toBe(index + 1)
    }
    const beforeResize = ui.composer.plainText
    for (const width of [140, 40, 100]) {
      setup.resize(width, 30)
      await setup.flush()
      expect(ui.composer.plainText).toBe(beforeResize)
      expect(ui.draft.imageCount).toBe(4)
    }
    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => ui.draft.imageCount === 5)
    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => ui.status.plainText.includes("4 images or files"))
    expect(ui.draft.imageCount).toBe(5)
    ui.composer.submit()
    await waitUntil(() => sentOptions.length === 1)
    expect(sentOptions[0]?.media).toHaveLength(5)
    expect(sentOptions[0]?.media?.filter((item) => item.path)).toHaveLength(4)
    expect(sentOptions[0]?.media?.at(-1)?.data_url).toBe("data:image/png;base64,eA==")
    await waitUntil(() => ui.composer.plainText === "")
  })

  test("compacts large pastes in the composer without changing the sent text", async () => {
    const sent: string[] = []
    setup = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
    const app = mount(setup, sent)
    app.accept({ event: "attached", chat_id: "chat" })
    await Bun.sleep(1)
    const ui = app as unknown as {
      composer: TextareaRenderable
      status: { plainText: string }
    }
    const pasted = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n")

    await setup.mockInput.pasteBracketedText(pasted)
    await setup.flush()
    expect(ui.composer.plainText).toBe("[Pasted 12 lines] ")
    expect(ui.status.plainText).toContain("Pasted 12 lines")

    ui.composer.submit()
    await waitUntil(() => sent.length === 1)
    expect(sent).toEqual([pasted])
    expect(ui.composer.plainText).toBe("")
  })

  test("retains the image and text until acceptance and after upload failure", async () => {
    setup = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
    const transport = client()
    let rejectSend: (error: Error) => void = () => {}
    let resolveSend: (turnId: string) => void = () => {}
    let attempts = 0
    transport.sendAttachments = () => {
      attempts++
      return new Promise<string>((resolve, reject) => { resolveSend = resolve; rejectSend = reject })
    }
    const app = NanobotTui.mount(setup.renderer, options, transport,
      new MockTreeSitterClient({ autoResolveTimeout: 0 }), undefined,
      { read: async () => ({ mimeType: "image/png", dataUrl: "data:image/png;base64,eA==" }), dispose: async () => {} })
    app.accept({ event: "attached", chat_id: "chat" })
    const ui = app as unknown as { ready: boolean; composer: TextareaRenderable; draft: { imageCount: number }; status: { plainText: string } }
    await waitUntil(() => ui.ready)
    setup.mockInput.pressKey("v", { ctrl: true })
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
  })

  test("pastes clipboard images into removable placeholders and sends their data", async () => {
    const sent: string[] = []
    const sentOptions: MessageOptions[] = []
    let disposed = false
    const clipboard: ClipboardImageReader = {
      read: async () => ({
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,AAEC/w==",
      }),
      dispose: async () => { disposed = true },
    }
    setup = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
    const transport = client(sent, [], [], sentOptions)
    const recordSend = transport.send
    transport.send = (content, messageOptions) => {
      recordSend(content, messageOptions)
      return `image-turn-${sent.length}`
    }
    const app = NanobotTui.mount(
      setup.renderer,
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
        userMessages: Set<{ renderable: TextRenderable }>
      }
    }

    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => ui.composer.plainText === "[Image #1] ")
    expect(ui.status.plainText).toContain("Pasted Image #1")
    const placeholderStyle = ui.composer.syntaxStyle?.getStyle("image.placeholder")
    expect(placeholderStyle?.bold).toBeTrue()
    expect(placeholderStyle?.fg?.intent).toBe("default")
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

    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => ui.composer.plainText === "[Image #1] ")
    await setup.mockInput.typeText("[Image #1]")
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
    await setup.flush()
    const frame = setup.captureCharFrame()
    expect(frame).toContain("[Image #1]")
    expect(frame).not.toContain("clipboard-image-1.png")
    const userContent = [...ui.transcript.userMessages].at(-1)?.renderable.content
    expect(userContent).toBeInstanceOf(StyledText)
    const imageChunk = (userContent as StyledText).chunks.find(({ text }) => text === "[Image #1]")
    expect(imageChunk?.attributes).toBe(TextAttributes.BOLD)
    expect(imageChunk?.fg?.intent).toBe("default")

    await setup.mockInput.typeText("这是什么？ ")
    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => ui.composer.plainText === "这是什么？ [Image #1] ")
    setup.mockInput.pressTab()
    expect(ui.status.plainText).toContain("Attachments cannot be queued")
    expect(ui.composer.plainText).toBe("这是什么？ [Image #1] ")
    ui.composer.submit()
    await waitUntil(() => sent.length === 2)
    expect(sent[1]).toBe("这是什么？")
    expect(sentOptions[1]?.media).toHaveLength(1)
    expect(sentOptions[1]).not.toHaveProperty("displayContent")
    await setup.flush()
    expect(setup.captureCharFrame()).toContain("这是什么？ [Image #1]")

    setup.renderer.destroy()
    expect(disposed).toBeTrue()
  })

  test("keeps image placeholders atomic for cursor movement and deletion", async () => {
    const clipboard: ClipboardImageReader = {
      read: async () => ({
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,AAEC/w==",
      }),
      dispose: async () => undefined,
    }
    setup = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
    const app = NanobotTui.mount(
      setup.renderer,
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

    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => ui.composer.plainText === "[Image #1] ")
    await setup.flush()
    await setup.mockMouse.click(ui.composer.x + 5, ui.composer.y)
    expect(ui.composer.cursorOffset > 0 && ui.composer.cursorOffset < 10).toBeFalse()
    ui.composer.cursorOffset = 0
    setup.mockInput.pressArrow("right")
    await waitUntil(() => ui.composer.cursorOffset === 10)
    setup.mockInput.pressArrow("left")
    await waitUntil(() => ui.composer.cursorOffset === 0)

    setup.mockInput.pressArrow("right", { shift: true })
    await waitUntil(() => ui.composer.cursorOffset === 10)
    await setup.mockInput.typeText("replacement")
    await waitUntil(() => ui.draft.imageCount === 0)
    expect(ui.composer.plainText).toContain("replacement")
    expect(ui.composer.plainText).not.toContain("Image #1")

    ui.composer.setText("")
    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => ui.composer.plainText === "[Image #1] ")
    ui.composer.cursorOffset = 10
    setup.mockInput.pressArrow("left", { shift: true })
    await waitUntil(() => ui.composer.cursorOffset === 0)
    await setup.mockInput.typeText("replacement")
    await waitUntil(() => ui.draft.imageCount === 0)
    expect(ui.composer.plainText).toContain("replacement")
    expect(ui.composer.plainText).not.toContain("Image #1")

    ui.composer.setText("")
    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => ui.composer.plainText === "[Image #1] ")
    ui.composer.cursorOffset = 0
    setup.mockInput.pressKey("DELETE")
    await waitUntil(() => ui.draft.imageCount === 0)
    expect(ui.composer.plainText.trim()).toBe("")
    expect(ui.status.plainText).toContain("Removed Image #1")

    ui.composer.setText("")
    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => ui.composer.plainText === "[Image #1] ")
    ui.composer.cursorOffset = 10
    setup.mockInput.pressBackspace()
    await waitUntil(() => ui.draft.imageCount === 0)
    expect(ui.composer.plainText.trim()).toBe("")

    ui.composer.setText("")
    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => ui.composer.plainText === "[Image #1] ")
    ui.composer.setText("Image #1] ")
    await waitUntil(() => ui.draft.imageCount === 0)
    expect(ui.composer.plainText.trim()).toBe("")
  })

  test("keeps clipboard failures visible while an agent turn is active", async () => {
    const sent: string[] = []
    const clipboard: ClipboardImageReader = {
      read: async () => { throw new Error("No image in clipboard") },
      dispose: async () => undefined,
    }
    setup = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
    const app = NanobotTui.mount(
      setup.renderer,
      options,
      client(sent),
      new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      undefined,
      clipboard,
    )
    app.accept({ event: "attached", chat_id: "chat" })
    await waitUntil(() => (app as unknown as { ready: boolean }).ready)
    const composer = (app as unknown as { composer: TextareaRenderable }).composer
    composer.setText("start")
    composer.submit()
    await waitUntil(() => sent.length === 1)

    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => setup?.captureCharFrame().includes("No image in clipboard") === true)
  })

  test("keeps image placeholders out of command arguments", async () => {
    const sent: string[] = []
    const clipboard: ClipboardImageReader = {
      read: async () => ({
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,AAEC/w==",
      }),
      dispose: async () => undefined,
    }
    setup = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
    const app = NanobotTui.mount(
      setup.renderer,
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

    await setup.mockInput.typeText("/model ")
    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => ui.composer.plainText === "/model [Image #1] ")
    ui.composer.submit()
    await waitUntil(() => ui.status.plainText.includes("Remove attachments before running a command."))

    expect(sent).toEqual([])
    expect(ui.composer.plainText).toBe("/model [Image #1] ")
  })

  test("ignores a clipboard result that finishes after the renderer is destroyed", async () => {
    let resolveRead: ((image: {
      mimeType: "image/png"
      dataUrl: string
    }) => void) | undefined
    let disposed = false
    const clipboard: ClipboardImageReader = {
      read: () => new Promise((resolve) => { resolveRead = resolve }),
      dispose: async () => { disposed = true },
    }
    setup = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
    const app = NanobotTui.mount(
      setup.renderer,
      options,
      client(),
      new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      undefined,
      clipboard,
    )
    app.accept({ event: "attached", chat_id: "chat" })
    await waitUntil(() => (app as unknown as { ready: boolean }).ready)

    setup.mockInput.pressKey("v", { ctrl: true })
    await waitUntil(() => resolveRead !== undefined)
    setup.renderer.destroy()
    resolveRead?.({ mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" })
    await Bun.sleep(10)
    expect(disposed).toBeTrue()
  })

  test.each(["enter", "tab"])("submits a running goal with %s", async (key) => {
    const sent: string[] = []
    setup = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
    const transport = client(sent)
    transport.send = (content) => {
      sent.push(content)
      return sent.length === 1 ? "active" : "followup"
    }
    const app = NanobotTui.mount(
      setup.renderer, options, transport,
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
    setup.mockInput.pressEnter()
    await waitUntil(() => sent.length === 1)
    await waitUntil(() => ui.activeTurnId === "active")

    const goal = "/goal implement the plan we discussed"
    ui.composer.setText(goal)
    if (key === "enter") setup.mockInput.pressEnter()
    else setup.mockInput.pressTab()
    await waitUntil(() => ui.composer.plainText === "")

    expect(sent).toEqual(key === "enter" ? ["Discuss the migration plan", goal] : ["Discuss the migration plan"])
    expect(ui.activeTurnId).toBe("active")
    expect(ui.queuePreview.root.visible).toBe(key === "tab")
    app.accept({ event: "turn_end", chat_id: "chat", turn_id: "active" })
    await waitUntil(() => sent.length === 2)
    expect(sent).toEqual(["Discuss the migration plan", goal])
    expect(ui.queuePreview.root.visible).toBeFalse()
  })

  test("steers with Enter, queues with Tab, and restores queued text with Alt+Up", async () => {
    const sent: string[] = []
    const sentOptions: MessageOptions[] = []
    setup = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
    const app = NanobotTui.mount(
      setup.renderer,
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
    await setup.flush()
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
    setup.mockInput.pressTab()
    await waitUntil(() => ui.composer.plainText === "")
    expect(sent).toHaveLength(2)
    expect(ui.queuePreview.root.visible).toBeTrue()

    setup.mockInput.pressArrow("up", { meta: true })
    expect(ui.composer.plainText).toBe("after this turn")
    expect(ui.queuePreview.root.visible).toBeFalse()
    setup.mockInput.pressTab()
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
  })

  test("projects user turns from another terminal without duplicating replayed history", async () => {
    setup = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
    const app = mount(setup)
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
    await setup.flush()

    const state = app as unknown as { activeTurn: boolean; activeTurnId: string | null }
    const frame = setup.captureCharFrame()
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
  })

  test("reconciles simultaneous submits to the gateway-owned turn", async () => {
    const sent: string[] = []
    setup = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
    const app = mount(setup, sent)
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
  })

  test("recalls submitted prompts without stealing multiline cursor movement", async () => {
    const sent: string[] = []
    setup = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
    const app = mount(setup, sent)
    app.accept({ event: "attached", chat_id: "chat" })
    await Bun.sleep(1)
    const composer = (app as unknown as { composer: TextareaRenderable }).composer
    for (const [index, value] of ["first prompt", "second prompt"].entries()) {
      composer.setText(value)
      composer.submit()
      await waitUntil(() => sent.length === index + 1)
      app.accept({ event: "turn_end", chat_id: "chat" })
    }

    setup.mockInput.pressArrow("up")
    expect(composer.plainText).toBe("second prompt")
    setup.mockInput.pressArrow("up")
    expect(composer.plainText).toBe("first prompt")
    setup.mockInput.pressArrow("down")
    expect(composer.plainText).toBe("first prompt")
    setup.mockInput.pressArrow("down")
    expect(composer.plainText).toBe("second prompt")
    setup.mockInput.pressArrow("down")
    expect(composer.plainText).toBe("")

    setup.resize(36, 20)
    const wrapped = "这是一段会在狭窄输入框中自动换行而不是显式换行的中文内容"
    composer.setText(wrapped)
    composer.cursorOffset = wrapped.length
    await setup.renderOnce()
    expect(composer.virtualLineCount).toBeGreaterThan(1)

    setup.mockInput.pressArrow("up")
    expect(composer.plainText).toBe(wrapped)
  })

  test("discovers and completes gateway slash commands without sending them", async () => {
    setup = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
    const sent: string[] = []
    const app = mount(setup, sent)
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

    await setup.mockInput.typeText("/h")
    expect(ui.commandMenu.visible).toBe(true)
    setup.mockInput.pressTab()

    expect(ui.composer.plainText).toBe("/inspect ")
    expect(ui.commandMenu.visible).toBe(false)
    expect(sent).toEqual([])
  })

  test.each(["enter", "tab"])("completes /se to /sessions with %s", async (key) => {
    setup = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
    const sent: string[] = []
    const app = mount(setup, sent)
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

    await setup.mockInput.typeText("/se")
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("› /sessions")
    if (key === "enter") setup.mockInput.pressEnter()
    else setup.mockInput.pressTab()
    await waitUntil(() => ui.composer.plainText !== "/se")

    expect(ui.composer.plainText).toBe("/sessions")
    expect(sent).toEqual([])
  })

  test("discards the old skill menu and its late response when attaching another chat", async () => {
    setup = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
    const original = globalThis.fetch
    const pending = new Map<string, (name: string) => void>()
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname !== "/api/webui/skills") return Promise.resolve(Response.json({}))
      return new Promise<Response>(resolve => pending.set(url.searchParams.get("chat_id")!, name => {
        resolve(Response.json({ skills: [{ name, enabled: true, available: true, source: "project" }] }))
      }))
    }) as typeof fetch
    try {
      const transport = client()
      const app = NanobotTui.mount(setup.renderer, { ...options, apiUrl: "http://gateway.test", apiToken: "token" },
        transport, new MockTreeSitterClient({ autoResolveTimeout: 0 }))
      const ui = app as unknown as { skillCandidates: SkillCandidate[]; skillMenu: { visible: boolean }; ready: boolean }
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => pending.has("chat") && ui.ready)
      pending.get("chat")!("old-project")
      await waitUntil(() => ui.skillCandidates.length === 1)
      await setup.mockInput.typeText("$")
      await waitUntil(() => ui.skillMenu.visible)
      for (const chat of ["middle", "latest"]) {
        transport.activeChatId = chat
        app.accept({ event: "attached", chat_id: chat })
        expect(ui.skillMenu.visible).toBe(false)
        expect(ui.skillCandidates).toEqual([])
        await waitUntil(() => pending.has(chat))
      }
      pending.get("latest")!("new-project")
      await waitUntil(() => ui.skillCandidates[0]?.name === "new-project")
      pending.get("middle")!("stale-project")
      await Bun.sleep(0)
      expect(ui.skillCandidates.map(skill => skill.name)).toEqual(["new-project"])
    } finally {
      globalThis.fetch = original
    }
  })

  test("completes available skills with arrows, Enter, Tab, and Escape", async () => {
    setup = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
    const sent: string[] = []
    const app = mount(setup, sent)
    const ui = app as unknown as {
      ready: boolean
      composer: TextareaRenderable
      skillCandidates: SkillCandidate[]
      skillMenu: { visible: boolean }
    }
    app.accept({ event: "attached", chat_id: "chat" })
    await waitUntil(() => ui.ready)
    ui.skillCandidates = [
      { name: "simplify", description: "Simplify code", source: "workspace" },
      { name: "verify", description: "Verify public behavior", source: "builtin" },
    ]

    await setup.mockInput.typeText("$")
    expect(ui.skillMenu.visible).toBe(true)
    setup.mockInput.pressArrow("down")
    setup.mockInput.pressEnter()
    await waitUntil(() => ui.composer.plainText === "$verify ")
    expect(ui.skillMenu.visible).toBe(false)
    expect(sent).toEqual([])

    ui.composer.setText("")
    await setup.mockInput.typeText("please $sim")
    expect(ui.skillMenu.visible).toBe(true)
    setup.mockInput.pressTab()
    expect(ui.composer.plainText).toBe("please $simplify ")
    expect(ui.skillMenu.visible).toBe(false)

    ui.composer.setText("")
    await setup.mockInput.typeText("$")
    expect(ui.skillMenu.visible).toBe(true)
    setup.mockInput.pressEscape()
    await waitUntil(() => !ui.skillMenu.visible)
    expect(ui.skillMenu.visible).toBe(false)
    expect(ui.composer.plainText).toBe("$")

    ui.composer.setText("")
    await setup.mockInput.typeText("请用 $ver")
    expect(ui.skillMenu.visible).toBe(true)
    setup.mockInput.pressTab()
    expect(ui.composer.plainText).toBe("请用 $verify ")
    await setup.mockInput.typeText("now")
    expect(ui.composer.plainText).toBe("请用 $verify now")

    ui.composer.setText("use $verify later")
    ui.composer.cursorOffset = 8
    await waitUntil(() => ui.skillMenu.visible)
    ui.composer.cursorOffset = ui.composer.plainText.length
    await waitUntil(() => !ui.skillMenu.visible)

    ui.composer.setText("")
    await setup.mockInput.typeText("$missing")
    expect(ui.skillMenu.visible).toBe(true)
    ui.composer.submit()
    await waitUntil(() => sent.length === 1)
    expect(sent).toEqual(["$missing"])
    expect(ui.skillMenu.visible).toBe(false)
  })

  test("does not queue unmatched skill text when Tab dismisses completion", async () => {
    setup = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
    const sent: string[] = []
    const app = mount(setup, sent)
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
      source: "builtin",
    }]

    ui.composer.setText("start an active turn")
    ui.composer.submit()
    await waitUntil(() => sent.length === 1)

    await setup.mockInput.typeText("$missing")
    expect(ui.skillMenu.visible).toBe(true)
    setup.mockInput.pressTab()

    expect(ui.composer.plainText).toBe("$missing")
    expect(ui.skillMenu.visible).toBe(false)
    expect(ui.queuePreview.root.visible).toBe(false)

    app.accept({ event: "turn_end", chat_id: "chat", turn_id: "turn" })
    await Bun.sleep(1)
    expect(sent).toEqual(["start an active turn"])
  })

  test("runs bang commands through the gateway and copies their literal output without steering the agent", async () => {
    setup = await createRenderer({ width: 100, height: 32, screenMode: "alternate-screen" })
    const sent: string[] = []
    const sentOptions: MessageOptions[] = []
    const app = NanobotTui.mount(
      setup.renderer,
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
    await setup.flush()
    const text = ui.transcript.root.getChildren().flatMap((row) => row.getChildren())
      .find((child) => child instanceof TextRenderable && child.plainText === output)
    expect(text).toBeInstanceOf(TextRenderable)
    expect(setup.captureCharFrame()).toContain("![image](image.png) <b>HTML</b>")
    expect(setup.captureCharFrame()).toContain("\\(x_1^2\\)")
    expect(setup.captureCharFrame()).toContain("```mermaid")
    expect(ui.activeTurn).toBe(true)

    let copied = ""
    setup.renderer.copyToClipboardOSC52 = (value) => { copied = value; return true }
    if (!(text instanceof TextRenderable)) throw new Error("missing literal shell output")
    await setup.mockMouse.drag(text.screenX, text.screenY, text.screenX, text.screenY + text.height - 1)
    expect(setup.renderer.getSelection()?.getSelectedText()).toBe(output)
    setup.mockInput.pressCtrlC()
    await waitUntil(() => copied.length > 0)
    expect(copied).toBe(output)
  })
})
