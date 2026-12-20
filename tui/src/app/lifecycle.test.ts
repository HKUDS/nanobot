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
    setup = await createTestRenderer(rendererOptions)
    return setup
  }

  test("reconciles reconnect state, handles /stop while active or idle, and formats user-safe connection statuses", async () => {
    // Reconciles active state from attach hydration after reconnect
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

    // Returns to ready after /stop without a chat reply, even when already idle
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

    // Shows actionable connection states without implementation details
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
      expect(ui.status.plainText).not.toContain("Unable")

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
      expect(ui.status.plainText).not.toContain("Unable")

      ui.handleStatus("unavailable", "connection refused", {
        endpoint: "127.0.0.1:8769",
        attempt: 8,
        elapsedMs: 3_500,
        health: "unreachable",
      })
      expect(ui.status.plainText).toBe("Nanobot is taking longer to respond…")
      expect(ui.status.plainText).not.toContain("Unable")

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
    // Updates idle compaction in place to succeeded and cancelled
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

    // Keeps compaction separate from progress and streamed answers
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

    // Preserves compaction rows through pagination, theming, and session reset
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

    // Deduplicates compaction history against events queued during hydration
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
    // Replays events after asynchronous history hydration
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

    // Blocks submission until reconnect history is hydrated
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

    // Preserves drafts while a reconnected socket waits to attach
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

  test("stops renderer and transport cleanly via stop(), Ctrl+C, exit, and /exit", async () => {
    // stop() destroys renderer and transport together idempotently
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

    // Ctrl+C exits after input dispatch completes on an idle empty composer
    {
      const s = await createRenderer({ width: 72, height: 20, screenMode: "alternate-screen" })
      let closed = false
      const transport = client()
      transport.close = () => { closed = true }
      NanobotTui.mount(
        s.renderer,
        options,
        transport,
        new MockTreeSitterClient({ autoResolveTimeout: 0 }),
      )

      s.mockInput.pressCtrlC()

      expect(closed).toBe(false)
      expect(s.renderer.isDestroyed).toBe(false)
      await waitUntil(() => closed)
      expect(s.renderer.isDestroyed).toBe(true)
    }

    // Accepts exit command before gateway connection is ready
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
      const composer = (app as unknown as { composer: TextareaRenderable }).composer

      composer.setText("exit")
      composer.submit()
      await waitUntil(() => closed)

      expect(s.renderer.isDestroyed).toBe(true)
    }

    // Discovers and runs the local /exit command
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
    // Detaches with an assigned chat ID without sending or firing onExit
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

    // Detaches before gateway assigns a chat ID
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
