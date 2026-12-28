import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { CliRenderEvents, TextareaRenderable, TextRenderable } from "@opentui/core"
import { MockTreeSitterClient, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"
import { NanobotTui } from "./app"
import type { Transcript } from "../rendering/transcript"
import { options, client, mount, waitUntil, occurrences } from "./test-support"

describe("NanobotTui lifecycle", () => {
  const locale = process.env.LC_ALL
  beforeAll(() => { process.env.LC_ALL = "en" })
  afterAll(() => {
    if (locale === undefined) delete process.env.LC_ALL
    else process.env.LC_ALL = locale
  })
  let setup: TestRendererSetup | undefined

  function resetRenderer() {
    if (setup && !setup.renderer.isDestroyed) setup.renderer.destroy()
    setup = undefined
  }
  afterEach(resetRenderer)

  const createRenderer = async (rendererOptions: Parameters<typeof createTestRenderer>[0]) => {
    resetRenderer()
    setup = await createTestRenderer({ exitOnCtrlC: false, ...rendererOptions })
    return setup
  }

  test("reconciles reconnect state, handles /stop while active or idle, and formats user-safe connection statuses", async () => {
    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s)
      const state = () => (app as unknown as { activeTurn: boolean }).activeTurn
      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({ event: "delta", chat_id: "chat", text: "stale partial response" })
      expect(state()).toBe(true)

      app.accept({ event: "attached", chat_id: "chat" })
      await Bun.sleep(1)
      await s.flush()
      expect(state()).toBe(false)
      const restored = s.captureCharFrame()
      expect(restored).not.toContain("stale partial response")
      expect(occurrences(restored, ">_  nanobot")).toBe(1)
      app.accept({
        event: "goal_status",
        chat_id: "chat",
        status: "running",
        started_at: Date.now() / 1000 - 2,
      })
      expect(state()).toBe(true)
      app.accept({ event: "goal_status", chat_id: "chat", status: "idle" })
      expect(state()).toBe(false)
    }

    {
      const s = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
      const sent: string[] = []
      const app = mount(s, sent)
      const ui = app as unknown as {
        ready: boolean; composer: TextareaRenderable; status: TextRenderable
        commandMenu: { setCommands(commands: import("../client").SlashCommand[]): void }
      }
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => ui.ready)
      ui.commandMenu.setCommands([{ command: "/stop", title: "Stop", description: "Stop", argHint: "", acceptsArgs: false, lifecycle: "stop_active_turn" }])
      for (const active of [true, false]) {
        if (active) app.accept({ event: "goal_status", status: "running", chat_id: "chat", turn_id: "work" })
        ui.composer.setText("/stop")
        ui.composer.submit()
        await waitUntil(() => sent.length === (active ? 1 : 2))
        if (active) app.accept({ event: "turn_end", chat_id: "chat", turn_id: "work", outcome: "cancelled" })
        await s.flush()
        expect(ui.status.plainText).not.toContain("Stopping")
        expect(s.captureCharFrame()).not.toContain("/stop")
      }
      expect(sent).toEqual(["/stop", "/stop"])
    }

    {
      const s = await createRenderer({ width: 100, height: 20, screenMode: "alternate-screen" })
      const app = mount(s)
      const ui = app as unknown as {
        status: TextRenderable
        handleStatus(
          status: "starting" | "connecting" | "connected" | "reconnecting" | "unavailable" | "error",
          detail?: string,
          info?: {
            endpoint: string
            attempt: number
            elapsedMs: number
            health?: "ready" | "degraded" | "unreachable"
          },
        ): void
      }

      ui.handleStatus("starting", undefined, {
        endpoint: "127.0.0.1:8769",
        attempt: 1,
        elapsedMs: 0,
      })
      expect(ui.status.plainText).toBe("Getting ready…")

      ui.handleStatus("connecting")
      expect(ui.status.plainText).toBe("Getting ready…")

      ui.handleStatus("connected")
      expect(ui.status.plainText).toBe("Getting ready…")

      ui.handleStatus("error", "gateway sent an invalid event")
      expect(ui.status.plainText).toBe("Getting ready…")

      ui.handleStatus("reconnecting", "connection closed", {
        endpoint: "127.0.0.1:8769",
        attempt: 2,
        elapsedMs: 800,
      })
      expect(ui.status.plainText).toBe("Resuming…")

      ui.handleStatus("reconnecting", "connection closed", {
        endpoint: "127.0.0.1:8769",
        attempt: 2,
        elapsedMs: 900,
        health: "degraded",
      })
      expect(ui.status.plainText).toBe("Resuming…")

      ui.handleStatus("unavailable", "connection refused", {
        endpoint: "127.0.0.1:8769",
        attempt: 7,
        elapsedMs: 3_200,
        health: "degraded",
      })
      expect(ui.status.plainText).toBe("Still getting ready…")

      ui.handleStatus("unavailable", "connection refused", {
        endpoint: "127.0.0.1:8769",
        attempt: 8,
        elapsedMs: 3_500,
        health: "unreachable",
      })
      expect(ui.status.plainText).toBe("Nanobot is taking longer to respond…")

      ui.handleStatus("error", "gateway bootstrap failed: HTTP 401", {
        endpoint: "127.0.0.1:8769",
        attempt: 9,
        elapsedMs: 3_800,
      })
      expect(ui.status.plainText).toBe("Nanobot unavailable. Restart nanobot.")
      expect(ui.status.plainText).not.toContain("gateway")
      expect(ui.status.plainText).not.toContain("127.0.0.1")
      expect(ui.status.plainText).not.toContain("HTTP")
      expect(ui.status.plainText).not.toContain("attempt")
    }
  })

  test("renders compaction lifecycles in place, preserves order/pagination/theming/reset, and deduplicates across hydration", async () => {
    for (const [phase, copy] of [
      ["succeeded", "Context compacted."],
      ["cancelled", "Context compaction cancelled."],
    ] as const) {
      const s = await createRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
      const app = mount(s)
      const ui = app as unknown as {
        activeTurn: boolean
        transcript: Transcript
        composer: TextareaRenderable
      }
      ui.composer.setText("unfinished draft")
      const event = { event: "context_compaction", chat_id: "chat", compaction_id: "idle" } as const
      app.accept({ ...event, phase: "started" })
      await s.renderOnce()
      expect(s.captureCharFrame()).toContain("Compressing context…")
      const rows = ui.transcript.root.getChildren()
      app.accept({ ...event, phase })
      app.accept({ ...event, phase })
      app.accept({ ...event, phase: "started" })
      app.accept({ ...event, chat_id: "another-chat", compaction_id: "other", phase: "failed" })
      await s.renderOnce()
      const frame = s.captureCharFrame()
      expect(occurrences(frame, copy)).toBe(1)
      expect(frame).not.toContain("Compressing context")
      expect(frame).not.toContain("Unable to compact")
      expect(ui.transcript.root.getChildren()).toEqual(rows)
      expect(ui.activeTurn).toBe(false)
      expect(ui.composer.plainText).toBe("unfinished draft")
    }

    {
      const s = await createRenderer({ width: 80, height: 30, screenMode: "alternate-screen" })
      const app = mount(s)
      app.accept({ event: "delta", chat_id: "chat", text: "Answer before " })
      app.accept({ event: "message", chat_id: "chat", text: "First step", kind: "progress" })
      const event = { event: "context_compaction", chat_id: "chat", compaction_id: "capacity" } as const
      app.accept({ ...event, phase: "started" })
      app.accept({ event: "message", chat_id: "chat", text: "Second step", kind: "progress" })
      app.accept({ ...event, phase: "succeeded" })
      app.accept({ event: "delta", chat_id: "chat", text: "and after compaction" })
      expect((app as unknown as { activeTurn: boolean }).activeTurn).toBe(true)
      app.accept({ event: "stream_end", chat_id: "chat" })
      app.accept({ event: "turn_end", chat_id: "chat" })
      await s.flush()
      const frame = s.captureCharFrame()
      expect(frame).toContain("Answer before and after compaction")
      expect(frame.indexOf("First step")).toBeLessThan(frame.indexOf("Context compacted."))
      expect(frame.indexOf("Context compacted.")).toBeLessThan(frame.indexOf("Second step"))
      expect(occurrences(frame, "Context compacted.")).toBe(1)
    }

    {
      const s = await createRenderer({ width: 80, height: 28, screenMode: "alternate-screen" })
      const app = mount(s)
      const ui = app as unknown as {
        transcript: Transcript
        palette: { error: string }
      }
      ui.transcript.history([
        { role: "activity", content: "", compaction: { id: "recent", phase: "succeeded" } },
        { role: "assistant", content: "Recent answer" },
      ])
      await s.flush()
      await ui.transcript.prependHistory([
        { role: "assistant", content: "Earlier answer" },
        { role: "activity", content: "", compaction: { id: "older", phase: "failed" } },
        { role: "activity", content: "", compaction: { id: "recent", phase: "started" } },
      ])
      await s.flush()
      ui.transcript.scrollToEdge("top")
      await s.renderOnce()
      const frame = s.captureCharFrame()
      expect(occurrences(frame, "Context compacted.")).toBe(1)
      expect(frame).not.toContain("Compressing context")
      expect(frame).toContain("Earlier answer")
      expect(frame.indexOf("Earlier answer")).toBeLessThan(frame.indexOf("Unable to compact context."))
      expect(frame).toContain("Recent answer")
      expect(frame.indexOf("Unable to compact context.")).toBeLessThan(frame.indexOf("Recent answer"))
      s.renderer.emit(CliRenderEvents.THEME_MODE, "light")
      await s.flush()
      const failure = ui.transcript.root.getChildren()
        .flatMap((row) => row.getChildren())
        .find((child) => child instanceof TextRenderable && child.plainText.includes("Unable to compact"))
      expect(failure).toBeInstanceOf(TextRenderable)
      expect((failure as TextRenderable).fg.toInts().slice(0, 3)).toEqual([
        1, 3, 5,
      ].map((offset) => Number.parseInt(ui.palette.error.slice(offset, offset + 2), 16)))
      ui.transcript.reset({ workspace: "workspace", version: "test" })
      app.accept({ event: "context_compaction", chat_id: "chat", compaction_id: "recent", phase: "started" })
      await s.renderOnce()
      expect(s.captureCharFrame()).toContain("Compressing context…")
      expect(s.captureCharFrame()).not.toContain("Context compacted.")
    }

    {
      const s = await createRenderer({ width: 80, height: 22, screenMode: "alternate-screen" })
      const original = globalThis.fetch
      let resolveFetch: (value: Response) => void = () => undefined
      globalThis.fetch = (() => new Promise<Response>((resolve) => {
        resolveFetch = resolve
      })) as unknown as typeof fetch
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, apiUrl: "http://nanobot.test", apiToken: "token", chatId: "chat" },
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      try {
        app.accept({ event: "attached", chat_id: "chat" })
        const event = { event: "context_compaction", chat_id: "chat", compaction_id: "idle" } as const
        app.accept({ ...event, phase: "started" })
        app.accept({ ...event, phase: "succeeded" })
        resolveFetch(Response.json({
          schemaVersion: 3, projection: "events",
          events: [{ event: "context_compaction", chat_id: "chat", compaction_id: "idle", phase: "succeeded" }],
        }))
        await waitUntil(() => (app as unknown as { ready: boolean }).ready)
        await s.renderOnce()
        const frame = s.captureCharFrame()
        expect(occurrences(frame, "Context compacted.")).toBe(1)
        expect(frame).not.toContain("Compressing context")
        expect((app as unknown as { activeTurn: boolean }).activeTurn).toBe(false)
      } finally {
        globalThis.fetch = original
      }
    }
  })

  test("replays events after hydration, blocks submit during reconnect, and preserves drafts before attach", async () => {
    {
      const s = await createRenderer({ width: 80, height: 22, screenMode: "alternate-screen" })
      const original = globalThis.fetch
      let resolveFetch: (value: Response) => void = () => undefined
      globalThis.fetch = (() => new Promise<Response>((resolve) => {
        resolveFetch = resolve
      })) as unknown as typeof fetch
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, apiUrl: "http://nanobot.test", apiToken: "token", chatId: "chat" },
        client(),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )

      try {
        app.accept({ event: "attached", chat_id: "chat" })
        app.accept({ event: "delta", chat_id: "chat", text: "live after reconnect" })
        expect((app as unknown as { activeTurn: boolean }).activeTurn).toBe(false)
        resolveFetch(new Response(JSON.stringify({
          schemaVersion: 3, projection: "events",
          events: [{ event: "stream_end", chat_id: "chat", text: "persisted before reconnect" }],
          page: { has_more_before: false },
        })))
        await Bun.sleep(5)
        await s.flush()
        const frame = s.captureCharFrame()

        expect(frame.indexOf("persisted before reconnect")).toBeLessThan(
          frame.indexOf("live after reconnect"),
        )
        expect((app as unknown as { activeTurn: boolean }).activeTurn).toBe(true)
        app.accept({ event: "turn_end", chat_id: "chat" })
      } finally {
        globalThis.fetch = original
      }
    }

    {
      const sent: string[] = []
      const s = await createRenderer({ width: 80, height: 22, screenMode: "alternate-screen" })
      const original = globalThis.fetch
      let request = 0
      let resolveReconnect: (value: Response) => void = () => undefined
      globalThis.fetch = (() => {
        request += 1
        if (request === 1) {
          return Promise.resolve(new Response(JSON.stringify({
            schemaVersion: 3, projection: "events",
            events: [{ event: "stream_end", chat_id: "chat", text: "initial history" }],
            page: { has_more_before: false },
          })))
        }
        return new Promise<Response>((resolve) => {
          resolveReconnect = resolve
        })
      }) as unknown as typeof fetch
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, apiUrl: "http://nanobot.test", apiToken: "token", chatId: "chat" },
        client(sent),
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      const ui = app as unknown as {
        composer: TextareaRenderable
        ready: boolean
        status: TextRenderable
      }
      const composer = ui.composer

      try {
        app.accept({ event: "attached", chat_id: "chat" })
        await waitUntil(() => (app as unknown as { ready: boolean }).ready)
        app.accept({ event: "attached", chat_id: "chat" })
        composer.setText("sent during reconnect")
        composer.submit()
        await waitUntil(() => ui.status.plainText.includes("Not sent"))

        expect(sent).toEqual([])
        expect(composer.plainText).toBe("sent during reconnect")
        expect(ui.status.plainText).toContain("Not sent.")
        expect(ui.status.plainText).toContain("Press Enter to retry when ready.")

        resolveReconnect(new Response(JSON.stringify({
          schemaVersion: 3, projection: "events",
          events: [{ event: "stream_end", chat_id: "chat", text: "restored history" }],
          page: { has_more_before: false },
        })))
        await waitUntil(() => ui.ready)
        expect(ui.status.plainText).toBe("Not sent. Press Enter to retry.")
        composer.submit()
        await waitUntil(() => sent.length === 1)
        await s.flush()
        const frame = s.captureCharFrame()

        expect(sent).toEqual(["sent during reconnect"])
        expect(frame.indexOf("restored history")).toBeLessThan(frame.indexOf("sent during reconnect"))
      } finally {
        globalThis.fetch = original
      }
    }

    {
      const sent: string[] = []
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const app = mount(s, sent)
      const composer = (app as unknown as { composer: TextareaRenderable }).composer
      const connection = app as unknown as {
        ready: boolean
        submitPending: boolean
        handleStatus(
          status: "reconnecting" | "connected",
          detail?: string,
          info?: { endpoint: string; attempt: number; elapsedMs: number },
        ): void
      }

      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => connection.ready)
      connection.handleStatus("reconnecting", "connection closed", {
        endpoint: "127.0.0.1:8769",
        attempt: 1,
        elapsedMs: 0,
      })
      connection.handleStatus("connected")
      composer.setText("draft before attach")
      composer.submit()
      await waitUntil(() => !connection.submitPending)
      composer.submit()
      await waitUntil(() => !connection.submitPending)

      expect(sent).toEqual([])
      expect(composer.plainText).toBe("draft before attach")

      app.accept({ event: "attached", chat_id: "chat" })
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => connection.ready)
      expect(sent).toEqual([])
      composer.submit()
      await waitUntil(() => sent.length === 1)
      app.accept({ event: "attached", chat_id: "chat" })
      await Bun.sleep(5)

      expect(sent).toEqual(["draft before attach"])
    }
  })

  test("requires double Ctrl+C and slash commands to exit, closes overlays on Ctrl+C, and provides /help fallback", async () => {
    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      let closed = false
      const exited: string[] = []
      const transport = client()
      transport.close = () => { closed = true }
      const app = NanobotTui.mount(
        s.renderer,
        {
          ...options,
          chatId: "original-chat",
          onExit: (chatId) => {
            expect(s.renderer.isDestroyed).toBe(true)
            exited.push(chatId)
          },
        },
        transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )

      app.stop()
      app.stop()

      expect(closed).toBe(true)
      expect(s.renderer.isDestroyed).toBe(true)
      expect(exited).toEqual(["chat"])
    }

    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      let closed = false
      const transport = client()
      transport.close = () => { closed = true }
      const app = NanobotTui.mount(
        s.renderer,
        options,
        transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      const ui = app as unknown as {
        ready: boolean
        composer: TextareaRenderable
        status: TextRenderable
        diffViewer: { visible: boolean }
        commandMenu: { visible: boolean }
      }
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => ui.ready)

      // 1st Ctrl+C on empty idle composer arms confirmation instead of instant-exiting.
      s.mockInput.pressCtrlC()
      await Bun.sleep(20)
      expect(closed).toBe(false)
      expect(s.renderer.isDestroyed).toBe(false)
      expect(ui.status.plainText).toBe("Press Ctrl+C again to exit")

      // Typing a draft disarms exit confirmation; Ctrl+C clears draft without arming exit.
      await s.mockInput.typeText("draft")
      expect(ui.status.plainText).toBe("Ready")
      s.mockInput.pressCtrlC()
      await Bun.sleep(20)
      expect(ui.composer.plainText).toBe("")
      expect(closed).toBe(false)
      expect(ui.status.plainText).toBe("Ready")

      // Immediate second Ctrl+C after clearing draft only arms confirmation (no race exit).
      s.mockInput.pressCtrlC()
      await Bun.sleep(20)
      expect(closed).toBe(false)
      expect(ui.status.plainText).toBe("Press Ctrl+C again to exit")

      // Active turn ending just before Ctrl+C also only arms confirmation.
      app.accept({ event: "goal_status", chat_id: "chat", status: "running", turn_id: "race" })
      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "race" })
      s.mockInput.pressKey("a")
      s.mockInput.pressBackspace()
      s.mockInput.pressCtrlC()
      await Bun.sleep(20)
      expect(closed).toBe(false)
      expect(ui.status.plainText).toBe("Press Ctrl+C again to exit")

      // Ctrl+C closes overlays (/diff and command menu) cleanly instead of exiting.
      ui.composer.setText("/diff")
      ui.composer.submit()
      await waitUntil(() => ui.diffViewer.visible)
      s.mockInput.pressCtrlC()
      await Bun.sleep(20)
      expect(ui.diffViewer.visible).toBe(false)
      expect(closed).toBe(false)

      await s.mockInput.typeText("/he")
      await s.flush()
      expect(ui.commandMenu.visible).toBe(true)
      s.mockInput.pressCtrlC()
      expect(ui.commandMenu.visible).toBe(false)
      expect(ui.composer.plainText).toBe("/he")
      expect(closed).toBe(false)
      ui.composer.setText("")

      // Two consecutive Ctrl+C presses on an empty idle prompt exit cleanly.
      s.mockInput.pressCtrlC()
      expect(closed).toBe(false)
      s.mockInput.pressCtrlC()
      await waitUntil(() => closed)
      expect(s.renderer.isDestroyed).toBe(true)
    }

    {
      const s = await createRenderer({ width: 88, height: 34, screenMode: "alternate-screen" })
      const sent: string[] = []
      let closed = false
      const transport = client(sent)
      transport.close = () => { closed = true }
      const app = NanobotTui.mount(
        s.renderer,
        options,
        transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      const ui = app as unknown as { ready: boolean; composer: TextareaRenderable }
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => ui.ready)

      // Bare unprefixed chat words must send as normal messages, never kill the TUI.
      for (const word of ["exit", "quit", ":q"]) {
        ui.composer.setText(word)
        ui.composer.submit()
        await waitUntil(() => sent.includes(word))
        app.accept({ event: "turn_end", chat_id: "chat" })
      }
      expect(closed).toBe(false)
      expect(s.renderer.isDestroyed).toBe(false)
      expect(sent).toEqual(["exit", "quit", ":q"])

      // Local /help fallback renders commands & shortcuts without sending to gateway.
      ui.composer.setText("/help")
      ui.composer.submit()
      await waitUntil(() => ui.composer.plainText === "")
      await s.flush()
      const helpFrame = s.captureCharFrame()
      expect(helpFrame).toContain("Nanobot TUI commands:")
      expect(helpFrame).toContain("/edit")
      expect(helpFrame).toContain("Ctrl+C×2")
      expect(sent).toEqual(["exit", "quit", ":q"])

      // /quit exits cleanly.
      ui.composer.setText("/quit")
      ui.composer.submit()
      await waitUntil(() => closed)
      expect(sent).toEqual(["exit", "quit", ":q"])
      expect(s.renderer.isDestroyed).toBe(true)
    }

    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const sent: string[] = []
      let closed = false
      const transport = client(sent)
      transport.close = () => { closed = true }
      const app = NanobotTui.mount(
        s.renderer,
        options,
        transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      const ui = app as unknown as {
        composer: TextareaRenderable
        commandMenu: { visible: boolean }
      }

      await s.mockInput.typeText("/exit")
      await s.flush()
      expect(ui.commandMenu.visible).toBe(true)
      expect(s.captureCharFrame()).toContain("/exit")

      expect(ui.composer.plainText).toBe("/exit")
      ui.composer.submit()
      await waitUntil(() => closed)

      expect(sent).toEqual([])
      expect(s.renderer.isDestroyed).toBe(true)
    }
  })

  test("detaches cleanly with or without an assigned chat ID", async () => {
    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      const sent: string[] = []
      const detached: string[] = []
      const exited: string[] = []
      let closed = false
      const transport = client(sent)
      transport.close = () => { closed = true }
      const app = NanobotTui.mount(
        s.renderer,
        {
          ...options,
          onDetach: (chatId) => { if (chatId) detached.push(chatId) },
          onExit: (chatId) => { exited.push(chatId) },
        },
        transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      const ui = app as unknown as {
        composer: TextareaRenderable
        commandMenu: { visible: boolean }
      }

      await s.mockInput.typeText("/detach")
      await s.flush()
      expect(ui.commandMenu.visible).toBe(true)
      expect(s.captureCharFrame()).toContain("/detach")

      ui.composer.submit()
      await waitUntil(() => closed)

      expect(sent).toEqual([])
      expect(detached).toEqual(["chat"])
      expect(exited).toEqual([])
      expect(s.renderer.isDestroyed).toBe(true)
    }

    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      let detached = false
      const transport = { ...client(), activeChatId: "" }
      const app = NanobotTui.mount(
        s.renderer,
        { ...options, onDetach: (chatId) => {
          expect(chatId).toBeUndefined()
          detached = true
        } },
        transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )
      const composer = (app as unknown as { composer: TextareaRenderable }).composer

      composer.setText("/detach")
      composer.submit()
      await waitUntil(() => detached)

      expect(s.renderer.isDestroyed).toBe(true)
    }
  })
})
