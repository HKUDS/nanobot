import { afterEach, describe, expect, test } from "bun:test"
import { BoxRenderable, CliRenderEvents, MarkdownRenderable, TextareaRenderable, TextRenderable } from "@opentui/core"
import { MockTreeSitterClient, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"
import { NanobotTui } from "./app"
import { DARK, LIGHT, StatusShimmer, TERMINAL } from "./theme"
import { options, client, mount, waitUntil, occurrences } from "./test-support"
import type { Transcript } from "../rendering/transcript"

describe("NanobotTui transcript", () => {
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

  const helpText = ["Commandes nanobot", "/model [preset]", "/dream-prompt [init]"]
  const failedTurn = (failure_error_kind: string) => ({
    event: "turn_end", chat_id: "chat", turn_id: "empty", outcome: "failed", failure_kind: "model", failure_error_kind,
  }) as const

  test("renders localized command results, failure turns, and deferred compaction live and across reattach", async () => {
    const cases = [
      { name: "literal help syntax", event: {
        event: "message", chat_id: "chat", turn_id: "help", side_channel: true, render_as: "text",
        text: "Commandes nanobot :\n/model [preset]\n/dream-prompt [init]", command_result: { command: "/help", parts: [
          { key: "help.title", values: {} }, { text: "/model [preset]" }, { text: "/dream-prompt [init]" },
        ] },
      } as const, liveText: helpText, replayText: helpText },
      { name: "empty reply", event: failedTurn("empty_final_response"),
        liveText: ["Le modèle n’a pas fourni de réponse finale."], replayText: ["模型未傳回最終答覆。"] },
      { name: "provider failure", event: failedTurn("connection"),
        liveText: ["Could not connect to the model provider"], replayText: ["Could not connect to the model provider"] },
      { name: "tool failure", event: { event: "turn_end", chat_id: "chat", turn_id: "tool", outcome: "failed", failure_kind: "tool" } as const,
        liveText: ["Un outil a échoué avant la fin de la requête"], replayText: ["工具執行失敗"] },
      { name: "context limit", event: failedTurn("context_window_exceeded"),
        liveText: ["fenêtre de contexte", "/new"], replayText: ["上下文視窗", "/new"] },
      { name: "output limit", event: failedTurn("empty_final_response_length"),
        liveText: ["Le modèle a atteint sa limite de sortie avant de donner une réponse finale."], replayText: ["模型在給出最終答覆前已達輸出上限。"] },
    ]
    for (const { event, liveText, replayText } of cases) {
      const s = await createRenderer({ width: 100, height: 24, screenMode: "alternate-screen" })
      const original = globalThis.fetch
      const lang = process.env.LC_ALL
      globalThis.fetch = Object.assign(async () => Response.json({
        schemaVersion: 3, projection: "events", events: [event],
      }), { preconnect: original.preconnect })
      try {
        process.env.LC_ALL = "fr_FR.UTF-8"
        const app = NanobotTui.mount(s.renderer, { ...options, apiUrl: "http://fixture", apiToken: "fixture" }, client())
        app.accept({ event: "attached", chat_id: "chat" })
        app.accept(event)
        await s.flush()
        const live = s.captureCharFrame()
        for (const text of liveText) expect(live).toContain(text)
        process.env.LC_ALL = "zh_TW.UTF-8"
        app.accept({ event: "attached", chat_id: "chat" })
        const ui = app as unknown as { ready: boolean; activeTurn: boolean; contextWindowTokens: number }
        if (event.event === "turn_end") {
          // The snapshot already includes the end queued while reattach is fetching it.
          expect(ui.ready).toBe(false)
          app.accept({ event: "goal_status", chat_id: "chat", turn_id: event.turn_id, status: "running" })
          app.accept({ ...event, context_window_tokens: 64000 })
          await waitUntil(() => ui.contextWindowTokens === 64000)
        }
        await waitUntil(() => ui.ready)
        await s.flush()
        const replay = s.captureCharFrame()
        for (const text of replayText) expect(occurrences(replay, text)).toBe(1)
        if (event.event === "turn_end") {
          expect(ui.activeTurn).toBe(false)
          app.accept({ ...event, turn_id: "another-turn" })
          await s.flush()
          expect(occurrences(s.captureCharFrame(), replayText[0]!)).toBe(2)
        }
      } finally {
        globalThis.fetch = original
        if (lang === undefined) delete process.env.LC_ALL
        else process.env.LC_ALL = lang
      }
    }

    // Deferred localized slash results and compaction without consuming active answer
    {
      const lang = process.env.LC_ALL
      process.env.LC_ALL = "fr_FR.UTF-8"
      try {
        const s = await createRenderer({ width: 100, height: 26, screenMode: "alternate-screen" })
        const app = mount(s)
        app.accept({ event: "delta", chat_id: "chat", turn_id: "agent", text: "Beginning" })
        app.accept({ event: "turn_failure_notice", chat_id: "chat", failure_kind: "internal" })
        expect((app as unknown as { activeTurn: boolean }).activeTurn).toBe(true)
        app.accept({ event: "message", chat_id: "chat", text: "Modèle actuel : `{preset}`\nRaw {model}", side_channel: true, turn_id: "notice",
          command_result: { command: "/model", parts: [{ key: "model.current", values: { model: "{preset}" } }, { text: "Raw {model}" }] } })
        app.accept({ event: "context_compaction", chat_id: "chat", compaction_id: "manual", phase: "succeeded" })
        app.accept({ event: "delta", chat_id: "chat", turn_id: "agent", text: " to end" })
        app.accept({ event: "turn_end", chat_id: "chat", turn_id: "agent" })
        await s.flush()
        const frame = s.captureCharFrame()
        for (const text of ["Une erreur interne a empêché la requête d’aboutir", "Modèle actuel", "{preset}", "Raw {model}", "Contexte compressé.", "Beginning to end"]) expect(frame).toContain(text)
      } finally {
        if (lang === undefined) delete process.env.LC_ALL
        else process.env.LC_ALL = lang
      }
    }
  })

  test("paginates earlier history, isolates literal shell output, reconciles canonical stream-end, and coalesces deltas", async () => {
    // PageUp loads earlier transcript pages in place
    {
      const s = await createRenderer({ width: 100, height: 40, screenMode: "alternate-screen" })
      const original = globalThis.fetch
      const requests: string[] = []
      const oldest = "oldest answer `ticks` __pycache__\n  ![image](image.png) <b>HTML</b>\n"
      const recent = "recent answer \\(x_1^2\\)\n```mermaid\ngraph TD; A --> B\n```\n"
      globalThis.fetch = ((input: string | URL | Request) => {
        const url = String(input)
        requests.push(url)
        const older = url.includes("before=older-page")
        return Promise.resolve(new Response(JSON.stringify({
          schemaVersion: 3, projection: "events",
          events: older
            ? [
                failedTurn("empty_final_response"),
                { event: "user_message", chat_id: "chat", starts_turn: false, text: "!cat oldest.log", turn_id: "old-shell" },
                { event: "message", chat_id: "chat", text: oldest, render_as: "text", turn_id: "old-shell" },
              ]
            : [
                { event: "user_message", chat_id: "chat", starts_turn: false, text: "!cat recent.log", turn_id: "recent-shell" },
                { event: "message", chat_id: "chat", text: recent, render_as: "text", turn_id: "recent-shell" },
                { event: "stream_end", chat_id: "chat", text: "Normal \\(x_1^2\\)", turn_id: "agent" },
              ],
          page: older
            ? { has_more_before: false, before_cursor: null }
            : { has_more_before: true, before_cursor: "older-page" },
        })))
      }) as typeof fetch
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, apiUrl: "http://nanobot.test", apiToken: "secret", chatId: "chat" },
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )

      try {
        app.accept({ event: "attached", chat_id: "chat" })
        await waitUntil(() => (app as unknown as { ready: boolean }).ready)
        s.mockInput.pressKey("\u001B[5~")
        await waitUntil(() => requests.length === 2)
        await waitUntil(() => !(app as unknown as { historyLoadingOlder: boolean }).historyLoadingOlder)
        await s.flush()
        const frame = s.captureCharFrame()

        expect(frame).toContain("×")
        expect(frame.indexOf("×")).toBeLessThan(frame.indexOf("!cat oldest.log"))
        expect(frame.indexOf("!cat oldest.log")).toBeLessThan(frame.indexOf("!cat recent.log"))
        expect(frame.indexOf("oldest answer")).toBeLessThan(frame.indexOf("recent answer"))
        expect((app as unknown as { historyHasMore: boolean }).historyHasMore).toBe(false)
        const transcript = (app as unknown as { transcript: Transcript }).transcript
        const cells = transcript.root.getChildren().flatMap((row) => row.getChildren())
        expect(cells.filter((child) => child instanceof TextRenderable)
          .map((child) => child.plainText)).toEqual(expect.arrayContaining([oldest, recent]))
        expect(cells.filter((child) => child instanceof MarkdownRenderable)
          .map((child) => child.content)).toEqual(["Normal x₁²"])
        expect(frame).toContain("![image](image.png) <b>HTML</b>")
        expect(frame).toContain("```mermaid")

        const composer = (app as unknown as { composer: TextareaRenderable }).composer
        s.mockInput.pressArrow("up")
        expect(composer.plainText).toBe("!cat recent.log")
        s.mockInput.pressArrow("up")
        expect(composer.plainText).toBe("!cat oldest.log")
      } finally {
        globalThis.fetch = original
      }
    }

    // Literal shell output from another client without replacing pending Markdown reply
    {
      const s = await createRenderer({ width: 100, height: 26, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "goal_status", chat_id: "chat", status: "running", turn_id: "agent" })
      app.accept({ event: "message", chat_id: "chat", text: "Normal \\(x_1^2\\)", turn_id: "agent" })
      const output = "  __pycache__ `ticks` ![image](image.png) <b>HTML</b>\n"
      app.accept({ event: "message", chat_id: "chat", text: output, render_as: "text", turn_id: "other-shell" })
      await s.flush()
      expect(s.captureCharFrame()).toContain("__pycache__ `ticks` ![image](image.png) <b>HTML</b>")
      const ui = app as unknown as { activeTurn: boolean; transcript: Transcript }
      expect(ui.activeTurn).toBe(true)

      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "agent" })
      await s.flush()
      const cells = ui.transcript.root.getChildren().flatMap((row) => row.getChildren())
      expect(cells.some((child) => child instanceof TextRenderable && child.plainText === output)).toBe(true)
      expect(cells.some((child) => child instanceof MarkdownRenderable && child.content === "Normal x₁²")).toBe(true)
      expect(ui.activeTurn).toBe(false)
    }

    // Replaces streamed drafts with canonical stream-end text
    {
      const s = await createRenderer({ width: 80, height: 20, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "delta", chat_id: "chat", text: "draft signed://expired" })
      app.accept({
        event: "stream_end",
        chat_id: "chat",
        text: "canonical https://nanobot.test/signed/current",
        resuming: true,
        merge_next: true,
      })
      app.accept({ event: "delta", chat_id: "chat", text: " tail" })
      app.accept({
        event: "stream_end",
        chat_id: "chat",
        text: "final https://nanobot.test/signed/current tail",
      })
      app.accept({ event: "turn_end", chat_id: "chat" })
      await s.flush()
      const frame = s.captureCharFrame()

      expect(frame).toContain("final https://nanobot.test/signed/current tail")
      expect(frame).not.toContain("canonical https://nanobot.test/signed/current")
      expect(frame).not.toContain("draft signed://expired")
    }

    // Paints first token immediately and coalesces the rest per frame
    {
      const s = await createRenderer({ width: 80, height: 20, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "delta", chat_id: "chat", text: "first" })
      const transcript = (app as unknown as {
        transcript: {
          live: { markdown: { content: string; streaming: boolean } } | null
        }
      }).transcript
      const markdown = transcript.live?.markdown
      expect(markdown?.content).toBe("first")

      for (let index = 0; index < 1_000; index += 1) {
        app.accept({ event: "delta", chat_id: "chat", text: " token" })
      }
      expect(markdown?.content).toBe("first")

      app.accept({ event: "stream_end", chat_id: "chat" })
      expect(markdown?.content).toBe(`first${" token".repeat(1_000)}`)
      expect(markdown?.streaming).toBe(false)
    }
  })

  test("handles selection OSC 52 copy, clearing on chrome click, and composer focus preservation", async () => {
    // Full-screen selection copy through OSC 52
    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s)
      let copied = ""
      s.renderer.copyToClipboardOSC52 = (text: string) => {
        copied = text
        return true
      }

      await s.renderOnce()
      app.accept({ event: "delta", chat_id: "chat", text: "selected answer" })
      app.accept({ event: "stream_end", chat_id: "chat" })
      await s.flush()
      const rows = s.captureCharFrame().split("\n")
      const y = rows.findIndex((row) => row.includes("selected answer"))
      const x = rows[y]?.indexOf("selected answer") ?? -1
      expect(x).toBeGreaterThanOrEqual(0)
      expect(y).toBeGreaterThanOrEqual(0)

      await s.mockMouse.drag(x, y, x + "selected answer".length, y)
      expect(s.renderer.getSelection()?.getSelectedText()).toBe("selected answer")
      s.mockInput.pressCtrlC()
      await Bun.sleep(10)
      await s.flush()

      expect(copied).toBe("selected answer")
      expect(s.renderer.getSelection()).toBeNull()
    }

    // Clears transcript selection when clicking non-content chrome
    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s)
      const status = (app as unknown as { status: TextRenderable }).status
      app.accept({ event: "delta", chat_id: "chat", text: "selectable answer" })
      app.accept({ event: "stream_end", chat_id: "chat" })
      await s.flush()

      const rows = s.captureCharFrame().split("\n")
      const y = rows.findIndex((row) => row.includes("selectable answer"))
      const x = rows[y]?.indexOf("selectable answer") ?? -1
      await s.mockMouse.drag(x, y, x + "selectable answer".length, y)
      expect(s.renderer.getSelection()?.getSelectedText()).toBe("selectable answer")

      await s.mockMouse.click(status.x, status.y)
      expect(s.renderer.getSelection()).toBeNull()
    }

    // Keeps text input focus when focusable transcript is clicked
    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s)
      const ui = app as unknown as {
        composer: TextareaRenderable
        transcript: {
          root: { x: number; y: number; focused: boolean }
        }
      }
      app.accept({ event: "delta", chat_id: "chat", text: "clickable answer" })
      app.accept({ event: "stream_end", chat_id: "chat" })
      await s.flush()

      await s.mockMouse.click(ui.transcript.root.x + 1, ui.transcript.root.y + 1)

      expect(ui.composer.focused).toBe(true)
      expect(ui.transcript.root.focused).toBe(false)
    }
  })

  test("reuses a paused shimmer only while the visible status is unchanged", () => {
    const shimmer = new StatusShimmer()
    for (const palette of [DARK, LIGHT, TERMINAL]) {
      const still = shimmer.render("Thinking", "  1s", 14, palette)
      expect(shimmer.render("Thinking", "  1s", 15, palette)).toBe(still)
      const queued = shimmer.render("Thinking", "  2s  1 queued", 16, palette)
      expect(queued.chunks.at(-1)?.text).toBe("  2s  1 queued")
      const working = shimmer.render("Working", "  2s  1 queued", 17, palette)
      expect(working.chunks[0]?.text).toBe("W")
      expect(shimmer.render("Working", "  2s  1 queued", 23, palette)).not.toBe(working)
    }
  })

  test("animates active status shimmer and updates retry and terminal failure states in place", async () => {
    // Active Thinking/Working shimmer animation
    {
      const s = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
      const app = mount(s)
      s.renderer.emit(CliRenderEvents.THEME_MODE, "dark")
      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({ event: "reasoning_delta", chat_id: "chat", text: "hidden reasoning" })
      await s.flush()
      let frame = s.captureCharFrame()

      expect(frame).toMatch(/Thinking\s+\d+s/u)
      expect(frame).not.toMatch(/[◐◓◑◒⠋⠙⠹⠸]/u)
      expect(frame).not.toContain("hidden reasoning")
      const ui = app as unknown as {
        status: {
          content: { chunks: Array<{ fg?: { toInts(): number[] } }> }
          plainText: string
        }
        composer: TextareaRenderable
        composerFrame: BoxRenderable
      }
      const status = ui.status
      const statusColors = () => status.content.chunks
        .slice(0, "Thinking".length)
        .map((chunk) => chunk.fg?.toInts().join(","))
      const firstFrame = JSON.stringify(statusColors())
      await waitUntil(() => JSON.stringify(statusColors()) !== firstFrame, 2_000)
      expect(status.plainText).toMatch(/^Thinking\s+\d+s/u)
      expect(ui.composer.placeholder).toBe("Enter send now  Tab send next")
      expect(ui.composerFrame.height).toBe(3)
      const shimmerColors = new Set(
        status.content.chunks
          .slice(0, "Thinking".length)
          .map((chunk) => chunk.fg?.toInts().join(",")),
      )
      expect(shimmerColors.size).toBeGreaterThan(1)
      expect([...shimmerColors].some((value) => value?.startsWith("239,142,48"))).toBe(true)

      app.accept({
        event: "message",
        chat_id: "chat",
        text: "",
        kind: "tool_hint",
        tool_events: [{ phase: "start", name: "exec", arguments: { cmd: "pwd" } }],
      })
      await waitUntil(() => /^Working\s+\d+s/u.test(status.plainText), 2_000)
      await s.flush()
      frame = s.captureCharFrame()

      expect(frame).toMatch(/Working\s+\d+s/u)
      expect(frame).not.toMatch(/[◐◓◑◒⠋⠙⠹⠸]/u)
      expect(frame).toContain("› Running  pwd")
      expect(occurrences(frame, "pwd")).toBe(1)
      expect(status.plainText).not.toContain("pwd")
      app.accept({ event: "turn_end", chat_id: "chat" })
      await s.flush()
      expect(ui.composer.placeholder).toBe("Ask nanobot anything")
      expect(status.plainText).toMatch(/^Ready/u)
      const stopped = status.content
      await Bun.sleep(200)
      expect(status.content).toBe(stopped)
    }

    // Retry countdown transitions and explicit terminal model failure
    {
      const s = await createRenderer({ width: 96, height: 24, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({
        event: "goal_status",
        chat_id: "chat",
        status: "running",
        turn_id: "turn-1",
      })
      const ui = app as unknown as { status: { plainText: string } }

      app.accept({
        event: "retry_status",
        chat_id: "chat",
        turn_id: "turn-1",
        state: "waiting",
        attempt: 1,
        max_attempts: 4,
        error_kind: "connection",
        retry_after_s: 5,
      })
      expect(ui.status.plainText).toMatch(
        /^Could not connect to the model provider\. Retrying in [45]s \(attempt 1\/4\)\./u,
      )

      app.accept({
        event: "retry_status",
        chat_id: "chat",
        turn_id: "turn-1",
        state: "waiting",
        attempt: 2,
        max_attempts: 4,
        error_kind: "connection",
        retry_after_s: 3,
      })
      expect(ui.status.plainText).toContain("attempt 2/4")

      app.accept({
        event: "retry_status",
        chat_id: "chat",
        turn_id: "turn-1",
        state: "cleared",
        attempt: 2,
        max_attempts: 4,
        error_kind: "connection",
      })
      expect(ui.status.plainText).toMatch(/^Working\s+\d+s/u)

      app.accept({
        event: "turn_end",
        chat_id: "chat",
        turn_id: "turn-1",
        outcome: "failed",
        failure_kind: "model",
        failure_error_kind: "connection",
        failure_attempts: 4,
        failure_message: "Unlocalized server failure",
      })
      await s.renderOnce()
      const frame = s.captureCharFrame()
      const terminalFailure = "Could not connect to the model provider. The request still failed "
        + "on attempt 4, so retries stopped. Check the provider configuration or service status, "
        + "then try again."
      expect(frame).toContain("Could not connect to the model provider.")
      expect(frame.replace(/\s+/gu, " ")).toContain(terminalFailure)
      expect(frame).not.toContain("Unlocalized server failure")
      expect(ui.status.plainText).toBe("Ready")
    }
  })

  test("folds tool traces, groups collapsed file reads, and supports keyboard transcript navigation", async () => {
    // Folds long tool traces without discarding details
    {
      const s = await createRenderer({ width: 88, height: 24, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({
        event: "message",
        chat_id: "chat",
        text: "tool progress",
        kind: "tool_hint",
        tool_events: Array.from({ length: 10 }, (_, index) => ({
          phase: "end",
          call_id: `call-${index}`,
          name: `tool_${index}`,
        })),
      })
      await s.renderOnce()
      let frame = s.captureCharFrame()

      expect(frame).toContain("7 earlier steps  Ctrl+O expand")
      expect(frame).not.toContain("tool_0")
      expect(frame).toContain("tool_7")
      expect(frame).toContain("tool_9")

      // Completed traces still expand after live updates have ended.
      app.accept({ event: "turn_end", chat_id: "chat" })
      s.mockInput.pressKey("O", { ctrl: true })
      await s.renderOnce()
      frame = s.captureCharFrame()

      expect(frame).not.toContain("earlier steps")
      expect(frame).toContain("tool_0")
      expect(frame).toContain("tool_9")

      app.accept({
        event: "message",
        chat_id: "chat",
        text: "second tool group",
        kind: "tool_hint",
        tool_events: Array.from({ length: 8 }, (_, index) => ({
          phase: "end",
          call_id: `later-${index}`,
          name: `later_${index}`,
        })),
      })
      s.mockInput.pressKey("O", { ctrl: true })
      await s.renderOnce()
      const activities = [...(app as unknown as {
        transcript: { activities: Set<{ expanded: boolean }> }
      }).transcript.activities]

      expect(activities.map((activity) => activity.expanded)).toEqual([true, true])
      s.mockInput.pressKey("O", { ctrl: true })
      await s.renderOnce()
      expect(activities.map((activity) => activity.expanded)).toEqual([true, false])
      app.accept({ event: "turn_end", chat_id: "chat" })
    }

    // Groups consecutive file activity only in collapsed preview
    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({
        event: "message",
        chat_id: "chat",
        text: "file progress",
        kind: "tool_hint",
        tool_events: Array.from({ length: 6 }, (_, index) => ({
          phase: "end" as const,
          call_id: `read-${index}`,
          name: "read_file",
          arguments: { path: `/tmp/nanobot-workspace/src/file-${index}.ts` },
        })),
      })
      await s.renderOnce()
      let frame = s.captureCharFrame()

      expect(frame).toContain("6 steps  Ctrl+O expand")
      expect(frame).toContain("✓ Read 6 files")
      expect(frame).not.toContain("src/file-0.ts")

      s.mockInput.pressKey("O", { ctrl: true })
      await s.renderOnce()
      frame = s.captureCharFrame()

      expect(frame).not.toContain("Read 6 files")
      expect(frame).toContain("src/file-0.ts")
      expect(frame).toContain("src/file-5.ts")
    }

    // Keyboard transcript navigation without rebuilding the layout
    {
      const s = await createRenderer({ width: 64, height: 16, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)
      for (let index = 0; index < 24; index += 1) {
        app.accept({ event: "delta", chat_id: "chat", text: `answer ${index}` })
        app.accept({ event: "stream_end", chat_id: "chat" })
      }
      await s.flush()
      const internals = app as unknown as {
        status: { plainText: string }
        transcript: {
          root: {
            scrollTop: number
            scrollHeight: number
            height: number
            verticalScrollBar: { visible: boolean }
          }
        }
      }
      const scroll = internals.transcript.root

      s.mockInput.pressKey("HOME", { ctrl: true })
      await s.renderOnce()
      expect(scroll.scrollTop).toBe(0)

      app.accept({ event: "delta", chat_id: "chat", text: "new answer while reading above" })
      app.accept({ event: "stream_end", chat_id: "chat" })
      await s.renderOnce()
      expect(scroll.scrollTop).toBe(0)
      expect(scroll.verticalScrollBar.visible).toBe(false)
      expect(internals.status.plainText).toContain("Ctrl+End latest")

      s.mockInput.pressKey("\u001B[6~")
      await s.renderOnce()
      expect(scroll.scrollTop).toBeGreaterThan(0)

      s.mockInput.pressKey("END", { ctrl: true })
      await s.renderOnce()
      expect(scroll.scrollTop).toBeGreaterThanOrEqual(scroll.scrollHeight - scroll.height)
      expect(scroll.verticalScrollBar.visible).toBe(false)
      expect(internals.status.plainText).not.toContain("Ctrl+End latest")

      s.mockInput.pressKey("HOME", { ctrl: true })
      await waitUntil(() => internals.status.plainText.includes("Ctrl+End latest"))
      expect(scroll.verticalScrollBar.visible).toBe(false)
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => (app as unknown as { ready: boolean }).ready)
      await s.renderOnce()
      expect(scroll.verticalScrollBar.visible).toBe(false)
      expect(internals.status.plainText).not.toContain("Ctrl+End latest")
    }
  })
})
