import { afterEach, describe, expect, test } from "bun:test"
import { BoxRenderable, CliRenderEvents, StyledText, TextareaRenderable, TextAttributes, TextRenderable, rgbToHex } from "@opentui/core"
import { MockTreeSitterClient, TestRecorder, setRendererCapabilities, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"
import { NanobotTui } from "./app"
import { TERMINAL } from "./theme"
import type { Transcript } from "../rendering/transcript"
import { footerHintCopy, terminalLocale } from "../platform/locale"
import { options, client, mount, waitUntil, occurrences, contrastRatio, HiddenScrollBox } from "./test-support"

describe("NanobotTui layout and themes", () => {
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

  test("anchors short transcripts, reflows across resizes, confines controls to composer, sizes headers, and survives narrow CJK/code resizes", async () => {
    {
      const s = await createRenderer({
        width: 100,
        height: 18,
        screenMode: "alternate-screen",
        consoleMode: "disabled",
      })
      const app = mount(s)
      const ui = app as unknown as {
        transcript: Transcript
        title: BoxRenderable
        status: TextRenderable
      }
      const positions = () => ({
        transcriptHeight: ui.transcript.root.height,
        titleY: ui.title.y,
        statusY: ui.status.y,
      })

      let anchoredPositions: ReturnType<typeof positions> | undefined
      for (const height of [18, 30, 36]) {
        s.resize(100, height)
        await s.renderOnce()
        expect(ui.title.y).toBe(ui.transcript.root.y + ui.transcript.root.height)
        expect(ui.status.y + ui.status.height).toBeLessThan(s.renderer.height)
        if (!anchoredPositions) anchoredPositions = positions()
        else expect(positions()).toEqual(anchoredPositions)
      }

      ui.transcript.user("A short prompt")
      await s.renderOnce()
      const promptPositions = positions()
      expect(promptPositions.titleY).toBeGreaterThan(anchoredPositions?.titleY || 0)

      s.resize(100, 40)
      await s.renderOnce()
      expect(positions()).toEqual(promptPositions)
    }

    {
      const s = await createRenderer({
        width: 100,
        height: 30,
        screenMode: "alternate-screen",
        consoleMode: "disabled",
      })
      const app = mount(s)

      for (const [width, height] of [[100, 30], [56, 18], [118, 36]] as const) {
        s.resize(width, height)
        await s.renderOnce()
        const frame = s.captureCharFrame()

        expect(s.renderer.width).toBe(width)
        expect(s.renderer.height).toBe(height)
        expect(occurrences(frame, "Ask nanobot anything")).toBe(1)
        expect(occurrences(frame, "Ready")).toBe(0)
        expect(occurrences(frame, "Getting ready…")).toBe(1)
        expect(occurrences(frame, "default ▾")).toBe(1)
      }

      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({ event: "delta", chat_id: "chat", text: "First **answer**." })
      app.accept({ event: "stream_end", chat_id: "chat", resuming: true })
      app.accept({
        event: "message",
        chat_id: "chat",
        text: "read_file(config.json)",
        kind: "tool_hint",
        tool_events: [
          { phase: "start", call_id: "read-1", name: "read_file", arguments: { path: "config.json" } },
          { phase: "end", call_id: "read-1", name: "read_file" },
        ],
      })
      app.accept({ event: "reasoning_delta", chat_id: "chat", text: "private chain of thought" })
      app.accept({ event: "reasoning_end", chat_id: "chat" })
      app.accept({ event: "delta", chat_id: "chat", text: "Second answer." })
      app.accept({ event: "stream_end", chat_id: "chat" })
      app.accept({ event: "turn_end", chat_id: "chat", latency_ms: 1200 })
      await s.flush()
      const frame = s.captureCharFrame()

      expect(occurrences(frame, "First **answer**.")).toBe(1)
      expect(occurrences(frame, "Second answer.")).toBe(1)
      expect(frame).toContain("✓ Read  config.json")
      expect(frame).not.toContain("› Read")
      expect(frame).not.toContain("private chain of thought")
      expect(frame).toContain("Ready  1.2s")
    }

    {
      const s = await createRenderer({ width: 100, height: 24, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        {
          ...options,
          model: "provider/resolved-model",
          modelPreset: "selected-preset",
          access: "full access",
        },
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      await s.renderOnce()

      const frame = s.captureCharFrame()
      expect(frame).not.toContain("provider/resolved-model")
      expect(frame).toContain("selected-preset ▾")
      expect(occurrences(frame, "full access")).toBe(1)
      expect(frame).toContain(options.workspace)

      // Narrow widths (<58 cols) must keep the high-risk full access indicator visible
      for (const narrowWidth of [54, 42, 30]) {
        s.resize(narrowWidth, 24)
        await s.renderOnce()
        const narrowFrame = s.captureCharFrame()
        expect(occurrences(narrowFrame, "full access")).toBe(1)
      }

      s.resize(52, 12)
      await s.renderOnce()
      expect(s.captureCharFrame()).toContain("full access")
      expect(s.captureCharFrame()).toContain("Ask nanobot anything")

      // Switching from restricted to full access while already narrow reveals full access immediately
      app.accept({
        event: "session_updated",
        chat_id: "chat",
        workspace_scope: { project_path: options.workspace, access_mode: "restricted" },
      })
      await s.flush()
      expect(occurrences(s.captureCharFrame(), "workspace access")).toBe(0)
      expect(s.captureCharFrame()).not.toContain("full access")
      app.accept({
        event: "session_updated",
        chat_id: "chat",
        workspace_scope: { project_path: options.workspace, access_mode: "full" },
      })
      await s.flush()
      expect(occurrences(s.captureCharFrame(), "full access")).toBe(1)
    }

    {
      const s = await createRenderer({ width: 100, height: 24, screenMode: "alternate-screen" })
      const workspace = String.raw`D:\Documents\GitHub\nanobot\.worktrees\responsive-header-fixture`
      NanobotTui.mount(
        s.renderer,
        { ...options, workspace },
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      await s.renderOnce()

      const frame = s.captureCharFrame()
      const headerWidth = () => {
        const border = s.captureCharFrame().split("\n").find((line) => line.includes("╭"))
        if (!border) throw new Error("header border was not rendered")
        return border.trim().length
      }

      expect(frame).toContain(workspace)
      expect(headerWidth()).toBe(s.renderer.width - 4)

      s.resize(120, 24)
      await s.renderOnce()
      expect(headerWidth()).toBe(s.renderer.width - 4)
    }

    {
      const s = await createRenderer({ width: 100, height: 30, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({
        event: "delta",
        chat_id: "chat",
        text: [
          "中文、emoji 👨‍💻 and combining text é reflow with the terminal.",
          "https://nanobot.test/a-very-long-unbroken-path-that-must-not-break-the-layout",
          "```ts",
          "const greeting = '你好，nanobot'",
          "```",
        ].join("\n\n"),
      })
      app.accept({ event: "stream_end", chat_id: "chat" })

      for (const [width, height] of [
        [240, 80],
        [42, 12],
        [30, 9],
        [20, 6],
        [12, 4],
        [8, 3],
        [4, 2],
        [84, 24],
        [48, 14],
        [110, 32],
      ] as const) {
        s.resize(width, height)
        await s.renderOnce()
        const frame = s.captureCharFrame()
        expect(s.renderer.width).toBe(width)
        expect(s.renderer.height).toBe(height)
        expect(frame).not.toContain("undefined")
        if (width >= 40 && height >= 9) {
          expect(occurrences(frame, "Enter send now  Tab send next")).toBe(1)
        } else if (width >= 28 && height >= 9) {
          expect(occurrences(frame, "Enter now  Tab next")).toBe(1)
        }
        expect(occurrences(frame, "default ▾")).toBe(height >= 14 ? 1 : 0)
      }
    }
  })

  test("inherits host background, reflows tables, keeps links clickable, renders fenced code and LaTeX", async () => {
    {
      const s = await createRenderer({ width: 96, height: 24, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({
        event: "delta",
        chat_id: "chat",
        text: Array.from({ length: 80 }, (_, index) => (
          `### Section ${index + 1}\n中文长回答、**bold** and [link](https://nanobot.test/${index + 1})`
        )).join("\n\n"),
      })
      app.accept({ event: "stream_end", chat_id: "chat" })
      app.accept({ event: "turn_end", chat_id: "chat" })
      await s.flush()

      const internals = app as unknown as {
        shell: { backgroundColor: { intent: string } }
        composerFrame: { backgroundColor: { intent: string } }
        composer: { backgroundColor: { intent: string } }
        transcript: { root: HiddenScrollBox }
        diffViewer: { scroll: HiddenScrollBox }
      }
      const lines = s.captureSpans().lines
      const spans = lines.flatMap((line) => line.spans)
      const brandedRows = lines.filter((line) => (
        line.spans.some((span) => span.bg.intent !== "default")
      ))

      expect(internals.shell.backgroundColor.intent).toBe("default")
      expect(internals.composerFrame.backgroundColor.intent).toBe("default")
      expect(internals.composer.backgroundColor.intent).toBe("default")
      expect(spans.length).toBeGreaterThan(0)
      expect(brandedRows).toHaveLength(0)
      for (const scrollBox of [internals.transcript.root, internals.diffViewer.scroll]) {
        for (const bar of [scrollBox.verticalScrollBar, scrollBox.horizontalScrollBar]) {
          expect(bar.visible).toBeFalse()
          expect(bar.slider.visible).toBeFalse()
          expect(bar.startArrow.visible).toBeFalse()
          expect(bar.endArrow.visible).toBeFalse()
        }
      }
    }

    {
      const s = await createRenderer({ width: 96, height: 24, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({
        event: "delta",
        chat_id: "chat",
        text: [
          "| Who | Content | Engagement |",
          "| --- | --- | --- |",
          "| @owner | A longer explanation that keeps context readable | 13 likes / 6 RT |",
          "| @reader | Short follow-up | Low interaction |",
        ].join("\n"),
      })
      app.accept({ event: "stream_end", chat_id: "chat" })
      app.accept({ event: "turn_end", chat_id: "chat" })

      for (const width of [96, 54, 96]) {
        s.resize(width, 24)
        await s.flush()
        const rendered = s.captureCharFrame().replace(/\s+/gu, " ")

        expect(rendered).toContain("Who")
        expect(rendered).toContain("Content")
        expect(rendered).toContain("Engagement")
        expect(rendered).toContain("@owner")
        expect(rendered).toContain("longer explanation")
        expect(rendered).toContain("keeps context")
        expect(rendered).toContain("readable")
        expect(rendered).toContain("13 likes / 6")
        expect(rendered).toContain("RT")
        expect(rendered).toContain("Low interaction")
        expect((app as unknown as {
          transcript: { root: HiddenScrollBox }
        }).transcript.root.horizontalScrollBar.visible).toBeFalse()
      }
    }

    {
      const s = await createRenderer({ width: 100, height: 24, screenMode: "alternate-screen" })
      setRendererCapabilities(s.renderer, { hyperlinks: true })
      const label = "HKUDS/nanobot#1234"
      const url = "https://github.com/HKUDS/nanobot/pull/1234"
      const content = `PR updated: [${label}](${url})`
      const labelStart = content.indexOf(label)
      const urlStart = content.indexOf(url)
      const treeSitterClient = new MockTreeSitterClient({ autoResolveTimeout: 0 })
      treeSitterClient.setMockResult({
        highlights: [
          [labelStart - 1, labelStart, "markup.link"],
          [labelStart, labelStart + label.length, "markup.link.label"],
          [labelStart + label.length, urlStart, "markup.link"],
          [urlStart, urlStart + url.length, "markup.link.url"],
          [urlStart + url.length, content.length, "markup.link"],
        ],
      })
      const app = NanobotTui.mount(s.renderer, options, client(), treeSitterClient)

      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({ event: "delta", chat_id: "chat", text: content })
      app.accept({ event: "stream_end", chat_id: "chat" })
      app.accept({ event: "turn_end", chat_id: "chat" })
      await s.flush()

      const lines = s.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes(label))
      const x = y >= 0 ? lines[y]!.indexOf(label) : -1
      expect([x, y]).not.toContain(-1)

      for (let offset = 0; offset < label.length; offset += 1) {
        expect(s.renderer.getLinkAt(x + offset, y)).toBe(url)
      }
    }

    {
      const s = await createRenderer({ width: 100, height: 30, screenMode: "alternate-screen" })
      const app = mount(s)
      const response = [
        "Commit types:",
        "",
        "```text",
        "feat:",
        "fix:",
        "perf:",
        "docs:",
        "test:",
        "refactor:",
        "chore:",
        "```",
        "",
        "Include the reason in the body.",
      ].join("\n")

      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({ event: "delta", chat_id: "chat", text: response })
      await s.flush()
      expect(s.captureCharFrame()).toContain("feat:")

      const recorder = new TestRecorder(s.renderer)
      recorder.rec()
      app.accept({ event: "stream_end", chat_id: "chat" })
      app.accept({ event: "turn_end", chat_id: "chat" })
      await s.flush()
      recorder.stop()

      expect(recorder.recordedFrames.length).toBeGreaterThan(0)
      expect(recorder.recordedFrames.every(({ frame }) => frame.includes("feat:"))).toBeTrue()
      expect(recorder.recordedFrames.every(({ frame }) => /│\s+feat:/u.test(frame))).toBeTrue()
      expect(recorder.recordedFrames.every(({ frame }) => (
        frame.includes("Include the reason in the body.")
      ))).toBeTrue()
    }

    {
      const s = await createRenderer({ width: 100, height: 30, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, theme: "light" },
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      const response = [
        "Commit types:",
        "",
        "```text",
        "feat:",
        "fix:",
        "perf:",
        "docs:",
        "test:",
        "refactor:",
        "chore:",
        "```",
        "",
        "Include the reason in the body.",
      ].join("\n")
      const transcript = (app as unknown as { transcript: Transcript }).transcript

      transcript.history([{ role: "assistant", content: response }])
      await s.flush()

      const codeLine = s.captureSpans().lines.find((line) => (
        line.spans.some((span) => span.text.includes("feat:"))
      ))
      const code = codeLine?.spans.find((span) => span.text.includes("feat:"))
      const rail = codeLine?.spans.find((span) => span.text.includes("│"))
      const frame = s.captureCharFrame()

      expect(frame).toContain("feat:")
      expect(frame).toMatch(/│\s+feat:/u)
      expect(code?.fg.toInts().slice(0, 3)).toEqual([24, 24, 27])
      expect(rail?.fg.toInts().slice(0, 3)).toEqual([113, 113, 122])
    }

    {
      const s = await createRenderer({ width: 96, height: 24, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({
        event: "delta",
        chat_id: "chat",
        text: [
          "缓存率：",
          "\\[\\text{缓存率}=\\frac{\\text{cached input tokens}}{\\text{total input tokens}}\\]",
          "结果：\\(66{,}000 \\times 94\\% \\approx 62{,}040\\)",
          "`\\(code\\)`",
        ].join("\n"),
      })
      app.accept({ event: "stream_end", chat_id: "chat" })
      const transcript = (app as unknown as {
        transcript: { assistant(content: string): void }
      }).transcript
      transcript.assistant("历史公式：\\(x_1^2 + y_2^2 = z^2\\)")
      await s.flush()
      const frame = s.captureCharFrame()

      expect(frame).toContain("缓存率 = cached input tokens / total input tokens")
      expect(frame).toContain("66,000 × 94% ≈ 62,040")
      expect(frame).toContain("历史公式：x₁² + y₂² = z²")
      expect(frame).toContain("\\(code\\)")
      expect(frame).not.toContain("\\frac")
      expect(frame).not.toContain("\\text")
    }
  })

  test("rethemes retained UI, styles quiet focus edge, renders asymmetric roles, aligns footer labels, and shows context usage", async () => {
    {
      const s = await createRenderer({ width: 80, height: 22, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({ event: "delta", chat_id: "chat", text: "# Existing answer" })
      app.accept({ event: "stream_end", chat_id: "chat" })
      app.accept({ event: "message", chat_id: "chat", text: "tool", kind: "tool_hint" })
      await s.renderOnce()

      const internals = app as unknown as {
        palette: { referenceBackground: string; text: string; border: string }
        shell: { backgroundColor: { intent: string } }
        composerFrame: {
          backgroundColor: { intent: string; toInts(): number[] }
        }
        composer: {
          backgroundColor: { intent: string; toInts(): number[] }
          textColor: { toInts(): number[] }
          syntaxStyle: { getStyle(name: string): { fg?: { toInts(): number[] } } | undefined } | null
        }
        transcript: {
          markdown: Set<{ fg?: { toInts(): number[] }; syntaxStyle: object }>
          frames: Set<{ borderColor: { toInts(): number[] } }>
          userRows: Map<{ backgroundColor: { intent: string; toInts(): number[] } }, { renderable: TextRenderable }>
          user(content: string, turnId?: string, media?: Array<{ kind: "image"; name: string }>): void
        }
      }
      internals.transcript.user("Existing question", undefined, [{
        kind: "image",
        name: "clipboard-image-1.png",
      }])
      const [userRow, userMessage] = [...internals.transcript.userRows][0]!
      const markdown = [...internals.transcript.markdown][0]
      const sessionFrame = [...internals.transcript.frames][0]
      const darkSyntax = markdown?.syntaxStyle
      const darkComposerSyntax = internals.composer.syntaxStyle

      expect(userRow?.backgroundColor.intent).toBe("default")

      s.renderer.emit(CliRenderEvents.THEME_MODE, "light")
      await s.flush()

      expect(internals.palette).toMatchObject({
        referenceBackground: "#FAFAFA",
        text: "#18181B",
        border: "#71717A",
      })
      expect(internals.shell.backgroundColor.intent).toBe("default")
      expect(internals.composerFrame.backgroundColor.toInts().slice(0, 3)).toEqual([236, 236, 239])
      expect(internals.composer.backgroundColor.toInts().slice(0, 3)).toEqual([236, 236, 239])
      expect(internals.composer.textColor.toInts().slice(0, 3)).toEqual([24, 24, 27])
      expect(sessionFrame?.borderColor.toInts().slice(0, 3)).toEqual([113, 113, 122])
      expect(userRow?.backgroundColor.toInts().slice(0, 3)).toEqual([236, 236, 239])
      expect(markdown?.fg?.toInts().slice(0, 3)).toEqual([24, 24, 27])
      expect(markdown?.syntaxStyle).not.toBe(darkSyntax)
      expect(internals.composer.syntaxStyle).not.toBe(darkComposerSyntax)
      expect(internals.composer.syntaxStyle?.getStyle("image.placeholder")?.fg?.toInts().slice(0, 3))
        .toEqual([163, 65, 7])
      const recolored = userMessage?.renderable.content as StyledText
      expect(recolored.chunks.find(({ text }) => text === "[Image #1]")?.fg?.toInts().slice(0, 3))
        .toEqual([163, 65, 7])
    }

    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, theme: "light" },
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      const internals = app as unknown as {
        ready: boolean
        composerFrame: {
          border: boolean | string[]
          borderColor: { toInts(): number[] }
          backgroundColor: { toInts(): number[] }
        }
        composer: {
          backgroundColor: { toInts(): number[] }
          placeholderColor: { toInts(): number[] }
        }
      }

      expect(internals.composerFrame.border).toEqual(["left"])
      expect(internals.composerFrame.borderColor.toInts().slice(0, 3)).toEqual([163, 65, 7])
      expect(internals.composerFrame.backgroundColor.toInts().slice(0, 3)).toEqual([236, 236, 239])
      expect(internals.composer.backgroundColor.toInts().slice(0, 3)).toEqual([236, 236, 239])
      expect(internals.composer.placeholderColor.toInts().slice(0, 3)).toEqual([82, 82, 91])

      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => internals.ready)
      await s.renderOnce()

      const composerLine = s.captureCharFrame().split("\n")
        .find((line) => line.includes("Ask nanobot anything")) || ""
      expect(composerLine).toContain("│")
      expect(composerLine).not.toContain("┌")
      expect(composerLine).not.toContain("┐")
    }

    {
      const s = await createRenderer({ width: 72, height: 24, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, theme: "dark" },
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({ event: "delta", chat_id: "chat", text: "Agent **answer**" })
      app.accept({ event: "stream_end", chat_id: "chat" })
      app.accept({ event: "turn_end", chat_id: "chat" })
      ;(app as unknown as { transcript: { user(content: string): void } }).transcript.user("User question")
      await s.flush()

      const frame = s.captureCharFrame()
      const userLine = frame.split("\n").find((line) => line.includes("User question")) || ""
      const agentLine = frame.split("\n").find((line) => line.includes("Agent **answer**")) || ""
      const headerLine = frame.split("\n").find((line) => line.includes(">_  nanobot")) || ""
      const headerBorder = frame.split("\n").find((line) => line.includes("╭")) || ""

      expect(userLine).toContain("› User question")
      expect(agentLine).toContain("• Agent **answer**")
      expect(userLine).not.toContain("│")
      expect(agentLine).not.toContain("│")
      expect(headerLine).toContain("│")
      expect(headerBorder.trim().length).toBe(s.renderer.width - 4)

      const transcript = (app as unknown as {
        transcript: {
          userRows: Map<{ backgroundColor: { intent: string; toInts(): number[] } }, unknown>
          styledText: Array<{
            renderable: { id: string; fg: { toInts(): number[] } }
            tone: string
          }>
        }
      }).transcript
      const userRow = [...transcript.userRows.keys()][0]
      const assistantMarker = transcript.styledText.find(({ renderable, tone }) => (
        tone === "muted" && renderable.id.includes("role-marker")
      ))

      expect(userRow?.backgroundColor.intent).toBe("rgb")
      expect(userRow?.backgroundColor.toInts().slice(0, 3)).toEqual([43, 44, 46])
      expect(assistantMarker?.tone).toBe("muted")
      expect(assistantMarker?.renderable.fg.toInts().slice(0, 3)).toEqual([161, 161, 170])
    }

    {
      const s = await createRenderer({ width: 72, height: 24, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "attached", chat_id: "chat" })
      ;(app as unknown as { transcript: { user(content: string): void } })
        .transcript.user("Aligned message")
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)
      await s.renderOnce()

      const lines = s.captureCharFrame().split("\n")
      const lineContaining = (needle: string): string => {
        const line = lines.find((candidate) => candidate.includes(needle))
        if (!line) throw new Error(`${needle} was not rendered`)
        return line
      }
      const messageLine = lineContaining("Aligned message")
      const composerLine = lineContaining("Ask nanobot anything")
      const contentColumn = messageLine.indexOf("Aligned message")

      expect(lineContaining("default ▾").indexOf("default ▾")).toBe(contentColumn)
      expect(lineContaining("Ready").indexOf("Ready")).toBe(contentColumn)
      expect(composerLine.indexOf("│")).toBe(messageLine.indexOf("›"))
      expect(composerLine.indexOf("Ask nanobot anything")).toBe(contentColumn)
    }

    {
      const s = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({
        event: "turn_end",
        chat_id: "chat",
        latency_ms: 1700,
        usage: {
          context_tokens: 14_700,
        },
        context_window_tokens: 128_000,
      })
      await s.flush()

      const footer = s.captureCharFrame().split("\n").find((line) => line.includes("Ready  1.7s")) || ""
      expect(footer).toContain("Ready  1.7s")
      expect(footer).toContain(footerHintCopy(terminalLocale()).contextUsage(11))
    }
  })

  test("keeps composer cursor cell readable at end of input across light, dark, and auto themes", async () => {
    for (const theme of ["light", "dark", "auto"] as const) {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, theme },
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      const ui = app as unknown as { ready: boolean; composer: TextareaRenderable }
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => ui.ready)
      await s.mockInput.pressKeys([..."Draft 中文🙂"])

      const expectCursorCell = async () => {
        await s.flush()
        const cursor = s.renderer.getCursorState()
        const spans = s.captureSpans().lines[cursor.y - 1]!.spans
        let column = 1
        const cell = spans.find((span) => {
          const containsCursor = column <= cursor.x && cursor.x < column + span.width
          column += span.width
          return containsCursor
        })!
        expect(cursor.visible).toBe(true)
        const buffer = s.renderer.currentRenderBuffer
        expect(buffer.buffers.char[(cursor.y - 1) * buffer.width + cursor.x - 1]).toBe(32)
        expect(cell.fg.equals(ui.composer.textColor)).toBe(true)
        expect(cell.bg.equals(ui.composer.backgroundColor)).toBe(true)
      }

      await expectCursorCell()
      s.mockInput.pressKey("HOME")
      s.mockInput.pressKey("END")
      await expectCursorCell()
      s.mockInput.pressArrow("left")
      s.mockInput.pressArrow("right")
      await expectCursorCell()
      s.mockInput.pressBackspace()
      await expectCursorCell()
      expect(ui.composer.plainText).toBe("Draft 中文")
      s.resize(18, 20)
      await expectCursorCell()
    }
  })

  test("keeps conversation and composer selections readable across Markdown blocks in light, dark, and auto themes", async () => {
    for (const theme of ["light", "dark", "auto"] as const) {
      const s = await createRenderer({ width: 96, height: 48, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, theme },
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      const ui = app as unknown as { transcript: Transcript; composer: TextareaRenderable }
      ui.transcript.user("User selection text")
      ui.transcript.assistant([
        "Normal selection text",
        "**Bold selection text**",
        "- List selection text",
        "```text\nCode selection text\n```",
        "| Heading |\n| --- |\n| Table selection text |",
      ].join("\n\n"))
      await s.flush()

      for (const text of [
        "User selection text", "Normal selection text", "Bold selection text",
        "List selection text", "Code selection text", "Table selection text",
      ]) {
        s.renderer.clearSelection()
        await s.flush()
        const lines = s.captureCharFrame().split("\n")
        const y = lines.findIndex((line) => line.includes(text))
        const x = lines[y]!.indexOf(text)
        await s.mockMouse.drag(x, y, x + text.length, y)
        await s.flush()
        expect(s.renderer.getSelection()?.getSelectedText()).toContain(text)
        const selected = s.captureSpans().lines[y]!.spans.find((span) => span.text.includes(text))!
        expect(selected.fg.intent).toBe("rgb")
        expect(selected.bg.intent).toBe("rgb")
        expect(contrastRatio(rgbToHex(selected.fg), rgbToHex(selected.bg))).toBeGreaterThanOrEqual(4.5)
      }

      if (theme === "auto") {
        for (const mode of ["light", "dark"] as const) {
          s.renderer.emit(CliRenderEvents.THEME_MODE, mode)
          await s.flush()
          expect(s.renderer.getSelection()?.getSelectedText()).toContain("Table selection text")
          const selected = s.captureSpans().lines.flatMap((line) => line.spans)
            .find((span) => span.text.includes("Table selection text"))!
          expect(selected.fg.intent).toBe("rgb")
          expect(selected.bg.intent).toBe("rgb")
          expect(contrastRatio(rgbToHex(selected.fg), rgbToHex(selected.bg))).toBeGreaterThanOrEqual(4.5)
        }
      }

      s.renderer.clearSelection()
      await s.mockInput.typeText("Composer selection text")
      s.mockInput.pressKey("HOME", { shift: true })
      await s.flush()
      expect(ui.composer.getSelectedText()).toBe("Composer selection text")
      const selected = s.captureSpans().lines.flatMap((line) => line.spans)
        .find((span) => span.text.includes("Composer selection text"))!
      expect(selected.fg.intent).toBe("rgb")
      expect(selected.bg.intent).toBe("rgb")
      expect(contrastRatio(rgbToHex(selected.fg), rgbToHex(selected.bg))).toBeGreaterThanOrEqual(4.5)
    }
  })

  test("preserves explicit themes, overlaps auto detection, uses terminal defaults until late mode, and guarantees contrast", async () => {
    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, theme: "light" },
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      const internals = app as unknown as { palette: { referenceBackground: string } }
      Object.defineProperty(s.renderer, "themeMode", { configurable: true, value: "dark" })

      await app.start()

      s.renderer.emit(CliRenderEvents.THEME_MODE, "dark")
      await s.renderOnce()

      expect(internals.palette.referenceBackground).toBe("#FAFAFA")
    }

    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      let connected = false
      let resolveMode: (mode: "light") => void = () => undefined
      s.renderer.waitForThemeMode = () => new Promise((resolve) => {
        resolveMode = resolve
      })
      Object.defineProperty(s.renderer, "themeMode", { configurable: true, value: "light" })
      const transport = client()
      transport.connect = () => { connected = true }
      const app = NanobotTui.mount(
        s.renderer,
        options,
        transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )

      const initialFrame = s.renderer.frameId
      const starting = app.start()
      await waitUntil(() => s.renderer.frameId > initialFrame)
      expect(connected).toBe(true)
      expect(s.renderer.isRunning).toBe(false)

      resolveMode("light")
      await starting
      expect((app as unknown as { palette: { referenceBackground: string } }).palette.referenceBackground).toBe("#FAFAFA")
      await s.mockInput.typeText("next input")
      await waitUntil(() => s.captureCharFrame().includes("next input"))
    }

    for (const mode of ["dark", "light"] as const) {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      let connected = false
      s.renderer.waitForThemeMode = async () => null
      Object.defineProperty(s.renderer, "themeMode", { configurable: true, value: null })
      const transport = client()
      transport.connect = () => { connected = true }
      const app = NanobotTui.mount(
        s.renderer,
        options,
        transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )

      await app.start()

      const transcript = (app as unknown as {
        transcript: {
          userRows: Map<{ backgroundColor: { intent: string } }, unknown>
          user(content: string): void
        }
      }).transcript
      transcript.user("Unknown terminal background")

      expect(connected).toBe(true)
      const ui = app as unknown as {
        composer: TextareaRenderable
        status: TextRenderable
      }
      expect(ui.composer.textColor.intent).toBe("default")
      expect(ui.composer.backgroundColor.intent).toBe("default")
      expect([...transcript.userRows.keys()][0]?.backgroundColor.intent).toBe("default")
      app.accept({ event: "delta", chat_id: "chat", text: "Readable answer" })
      app.accept({ event: "stream_end", chat_id: "chat" })
      await s.flush()
      expect(s.captureCharFrame()).toContain("Readable answer")
      for (const line of s.captureSpans().lines) {
        for (const span of line.spans) {
          if (span.text.trim()) expect(["default", "indexed"]).toContain(span.fg.intent)
        }
      }
      app.accept({ event: "reasoning_delta", chat_id: "chat", text: "thinking" })
      await s.flush()
      const terminalFrame = () => (ui.status.content as StyledText).chunks
        .slice(0, "Thinking".length)
        .map((chunk) => chunk.attributes ?? 0)
      const firstFrame = terminalFrame()
      await waitUntil(() => JSON.stringify(terminalFrame()) !== JSON.stringify(firstFrame), 2_000)
      const secondFrame = terminalFrame()
      expect(firstFrame).toContain(TextAttributes.BOLD)
      expect(secondFrame).not.toEqual(firstFrame)
      for (const chunk of (ui.status.content as StyledText).chunks) {
        expect(chunk.fg?.intent).toBe("default")
      }

      s.renderer.emit(CliRenderEvents.THEME_MODE, mode)
      await s.flush()
      const shimmerColors = () => new Set(
        (ui.status.content as StyledText).chunks
          .slice(0, "Thinking".length)
          .map((chunk) => chunk.fg?.toInts().slice(0, 3).join(",")),
      )
      await waitUntil(() => shimmerColors().size > 1, 2_000)
      expect(shimmerColors().size).toBeGreaterThan(1)
      expect(ui.composer.textColor.intent).toBe("rgb")
      expect(ui.composer.textColor.toInts().slice(0, 3)).toEqual(
        mode === "light" ? [24, 24, 27] : [236, 237, 238],
      )
      expect([...transcript.userRows.keys()][0]?.backgroundColor.intent).toBe("rgb")
    }

    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s)
      const internals = app as unknown as {
        palette: Record<string, string> & { referenceBackground: string; faint: string }
      }
      const assertContrast = (backgrounds: string[], checkBorder = false) => {
        for (const background of backgrounds) {
          for (const tone of ["text", "muted", "faint", "accent", "link", "success", "warning", "error", "user", "warm", "cool"]) {
            expect(contrastRatio(internals.palette[tone] ?? "", background)).toBeGreaterThanOrEqual(4.5)
          }
          if (checkBorder) {
            expect(contrastRatio(internals.palette.border ?? "", background)).toBeGreaterThanOrEqual(3)
          }
        }
        const turnContrast = contrastRatio(
          internals.palette.userBackground ?? "",
          internals.palette.referenceBackground,
        )
        expect(turnContrast).toBeGreaterThan(1.05)
        expect(turnContrast).toBeLessThan(1.5)
      }

      s.renderer.emit(CliRenderEvents.THEME_MODE, "dark")
      assertContrast([internals.palette.referenceBackground, "#282C34", "#282A36", "#282828", "#002B36"])
      expect(internals.palette.accent).toBe("#EF8E30")
      expect(internals.palette.user).toBe("#EF8E30")
      s.renderer.emit(CliRenderEvents.THEME_MODE, "light")
      assertContrast([internals.palette.referenceBackground, "#FFFFFF", "#FDF6E3", internals.palette.userBackground ?? "#ECECEF"], true)
      expect(internals.palette.accent).toBe("#A34107")
      expect(internals.palette.user).toBe("#A34107")

      // TERMINAL fallback preserves semantic color distinction via native ANSI indices without hardcoding RGB
      const semanticTokens = [
        TERMINAL.text,
        TERMINAL.muted,
        TERMINAL.accent,
        TERMINAL.link,
        TERMINAL.success,
        TERMINAL.warning,
        TERMINAL.error,
        TERMINAL.cool,
      ]
      for (const token of semanticTokens) {
        expect(typeof token === "string" ? "rgb" : token.intent).not.toBe("rgb")
      }
      const signatures = semanticTokens.map((token) =>
        typeof token === "string" ? token : `${token.intent}:${token.slot}`)
      expect(new Set(signatures).size).toBe(semanticTokens.length)
    }
  })
})
