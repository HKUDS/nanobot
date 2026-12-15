import { afterEach, describe, expect, test } from "bun:test"
import { type TextareaRenderable } from "@opentui/core"
import { MockTreeSitterClient, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"

import { NanobotTui } from "./app"
import type { UsagePanel } from "../views/usage-panel"
import type { RecoveryState } from "../client"

const originalFetch = globalThis.fetch
const page = (input = 9000) => ({
  schemaVersion: 3, projection: "events",
  events: [{
    event: "turn_end", chat_id: "chat", turn_id: "turn",
    usage: { prompt_tokens: 15000, context_tokens: 9000 }, context_window_tokens: 262144,
    round_usages: [
      { prompt_tokens: 3000, completion_tokens: 100, cached_tokens: 0 },
      { prompt_tokens: input, completion_tokens: 200, cached_tokens: 6000 },
    ],
  }],
})

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5)
  expect(predicate()).toBe(true)
}

interface MountedUI {
  composer: TextareaRenderable
  usagePanel: UsagePanel
  commandMenu: { visible: boolean }
  ready: boolean
}

describe("TUI /usage", () => {
  let setup: TestRendererSetup | undefined
  function cleanup() {
    if (setup && !setup.renderer.isDestroyed) setup.renderer.destroy()
    setup = undefined
    globalThis.fetch = originalFetch
  }
  afterEach(cleanup)

  async function mount(history: (init?: RequestInit) => Promise<Response> = async () => Response.json(page())) {
    cleanup()
    const sent: string[] = []
    const client = {
      activeChatId: "chat", connect() {}, close() {},
      send(content: string) { sent.push(content); return "turn" },
      async sendAttachments(content: string) { return this.send(content) },
      async editMessage() {},
      async inspectAttachment(): Promise<never> { throw new Error("file not found") },
      attach(chatId: string) { this.activeChatId = chatId },
      newChat() { this.activeChatId = "new-chat" },
      setWorkspaceScope() {},
      async updateRecovery(): Promise<RecoveryState> { return { status: "recovered", recovery_id: "r" } },
    }
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.includes("/webui-thread")) return history(init)
      return Response.json({ commands: [], sessions: [], skills: [], candidates: [] })
    }) as typeof fetch
    setup = await createTestRenderer({ width: 80, height: 30, screenMode: "alternate-screen", consoleMode: "disabled" })
    const app = NanobotTui.mount(setup.renderer, {
      wsUrl: "ws://localhost.invalid/ws", apiUrl: "http://nanobot.test", apiToken: "test-token",
      model: "test/model", modelPreset: "default", workspace: "/test", version: "test",
      access: "workspace access", theme: "dark",
    }, client, new MockTreeSitterClient({ autoResolveTimeout: 0 }))
    app.accept({ event: "attached", chat_id: "chat" })
    const ui = app as unknown as MountedUI
    await waitUntil(() => ui.ready)
    return { app, ui, sent, client }
  }

  async function close(ui: MountedUI) {
    setup!.mockInput.pressEscape()
    await waitUntil(() => !ui.usagePanel.visible)
  }

  async function open(ui: MountedUI) {
    ui.composer.setText("/usage")
    setup!.mockInput.pressEnter()
    await waitUntil(() => ui.usagePanel.visible)
    await setup!.flush()
  }

  test("completes, opens, navigates, resizes, handles empty/failed sessions, and never queues during a turn", async () => {
    // Completes and opens locally, navigates rounds, resizes, and returns to the composer
    {
      const { ui, sent } = await mount()
      await setup!.mockInput.typeText("/us")
      setup!.mockInput.pressTab()
      expect(ui.composer.plainText).toBe("/usage")
      setup!.mockInput.pressEnter()
      await waitUntil(() => ui.usagePanel.visible)
      await setup!.flush()
      let frame = setup!.captureCharFrame()
      expect(frame).toContain("Context 9k / 262k")
      expect(frame).toContain("Round 2/2  In 9,000  Out 200")
      expect(frame).toContain("←→ round")
      expect(sent).toEqual([])
      setup!.mockInput.pressArrow("left")
      await setup!.renderOnce()
      expect(setup!.captureCharFrame()).toContain("Round 1/2  In 3,000  Out 100")
      expect(setup!.captureCharFrame()).toContain("Cache 0%")
      for (const [width, height] of [[56, 18], [40, 10], [80, 30]] as const) {
        setup!.resize(width, height)
        await setup!.renderOnce()
        frame = setup!.captureCharFrame()
        expect(frame).toContain("Context 9k / 262k")
        expect(frame).toContain("Ask nanobot anything")
      }
      await close(ui)
      await setup!.renderOnce()
      expect(ui.usagePanel.visible).toBe(false)
      await setup!.mockInput.typeText("next prompt")
      expect(ui.composer.plainText).toBe("next prompt")
      expect(sent).toEqual([])
    }

    // Does not queue a local usage command after dismissing completion during a turn
    {
      const { app, ui, sent } = await mount()
      app.accept({ event: "message_accepted", chat_id: "chat", turn_id: "active", starts_turn: true })
      await setup!.mockInput.typeText("/usage")
      setup!.mockInput.pressEscape()
      await waitUntil(() => !ui.commandMenu.visible)
      setup!.mockInput.pressTab()
      expect(ui.composer.plainText).toBe("/usage")
      expect(ui.usagePanel.visible).toBe(false)
      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "active" })
      expect(sent).toEqual([])
      setup!.mockInput.pressEnter()
      await waitUntil(() => ui.usagePanel.visible)
      await setup!.flush()
      expect(setup!.captureCharFrame()).toContain("Context 9k / 262k")
      expect(sent).toEqual([])
    }

    // Keeps empty sessions and failed requests usable without sending the command
    {
      let fail = false
      const { ui, sent } = await mount(async () => {
        if (fail) throw new Error("offline")
        return new Response(null, { status: 404 })
      })
      await open(ui)
      expect(setup!.captureCharFrame()).toContain("No model-call usage available yet")
      await close(ui)
      fail = true
      await open(ui)
      expect(setup!.captureCharFrame()).toContain("Usage unavailable. Reopen /usage to retry.")
      await setup!.mockInput.typeText("hello")
      expect(ui.usagePanel.visible).toBe(false)
      expect(ui.composer.plainText).toBe("hello")
      expect(sent).toEqual([])
    }
  })

  test("coalesces bursts, retries queued refreshes after failure, and stays idle while hidden or streaming", async () => {
    // Coalesces burst into one trailing request without displaying stale snapshot
    {
      const pending: Array<(response: Response) => void> = []
      const { app, ui, sent } = await mount(() => new Promise((resolve) => pending.push(resolve)))
      await open(ui)
      for (let index = 0; index < 10; index++) {
        app.accept({ event: "turn_end", chat_id: "chat", turn_id: `turn-${index}` })
      }
      app.accept({ event: "context_compaction", chat_id: "chat", compaction_id: "c", phase: "succeeded" })
      expect(pending.length).toBe(1)
      pending[0]!(Response.json(page()))
      await waitUntil(() => pending.length === 2)
      await setup!.flush()
      expect(setup!.captureCharFrame()).toContain("Loading usage")
      pending[1]!(Response.json(page(12000)))
      await setup!.flush()
      expect(setup!.captureCharFrame()).toContain("In 12,000")
      expect(pending.length).toBe(2)
      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "turn" })
      expect(pending.length).toBe(3)
      pending[2]!(Response.json(page(15000)))
      await setup!.flush()
      expect(setup!.captureCharFrame()).toContain("Round 2/2  In 15,000  Out 200")
      expect(sent).toEqual([])
    }

    // Retries queued refresh after failure and stays idle while hidden or streaming
    {
      const pending: Array<(response: Response) => void> = []
      const { app, ui } = await mount(() => new Promise((resolve) => pending.push(resolve)))
      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "hidden" })
      expect(pending.length).toBe(0)
      await open(ui)
      for (let index = 0; index < 10; index++) {
        app.accept({ event: "delta", chat_id: "chat", turn_id: "active", text: "token " })
      }
      app.accept({ event: "context_compaction", chat_id: "chat", compaction_id: "c", phase: "started" })
      expect(pending.length).toBe(1)
      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "active" })
      pending[0]!(new Response(null, { status: 503 }))
      await waitUntil(() => pending.length === 2)
      pending[1]!(Response.json(page(12000)))
      await setup!.flush()
      expect(setup!.captureCharFrame()).toContain("In 12,000")
      await close(ui)
      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "hidden-again" })
      app.accept({ event: "context_compaction", chat_id: "chat", compaction_id: "c", phase: "succeeded" })
      expect(pending.length).toBe(2)
    }
  })

  test("aborts dismissed requests, cancels queued refreshes on typing/attach/destroy, and ignores stale responses", async () => {
    // Aborts dismissed requests and drops queued refreshes without disrupting reopened panel
    {
      const pending: Array<{ signal: AbortSignal | null | undefined; finish: (response: Response) => void }> = []
      const { app, ui } = await mount((init) => new Promise((finish) => pending.push({ signal: init?.signal, finish })))
      await open(ui)
      expect(pending[0]!.signal?.aborted).toBe(false)
      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "queued" })
      await close(ui)
      expect(pending[0]!.signal?.aborted).toBe(true)
      await open(ui)
      expect(pending.length).toBe(2)
      pending[0]!.finish(Response.json(page()))
      await setup!.flush()
      expect(setup!.captureCharFrame()).toContain("Loading usage")
      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "queued-new" })
      expect(pending.length).toBe(2)
      pending[1]!.finish(Response.json(page(12000)))
      await waitUntil(() => pending.length === 3)
      pending[2]!.finish(Response.json(page(15000)))
      await setup!.flush()
      expect(setup!.captureCharFrame()).toContain("In 15,000")
      expect(pending.length).toBe(3)
    }

    // Aborts usage and queued refreshes on typing, attach, and destroy
    for (const action of ["typing", "attach", "destroy"] as const) {
      let signal: AbortSignal | null | undefined
      let requests = 0
      const { app, ui, client } = await mount((init) => {
        requests++
        // Session hydration is independent of the usage request.
        if (requests > 1) return Promise.resolve(Response.json({ schemaVersion: 3, projection: "events", events: [] }))
        signal = init?.signal
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal!.reason), { once: true })
        })
      })
      await open(ui)
      app.accept({ event: "turn_end", chat_id: "chat", turn_id: "queued" })
      if (action === "typing") await setup!.mockInput.typeText("hello")
      else if (action === "attach") {
        client.attach("other-chat")
        app.accept({ event: "attached", chat_id: "other-chat" })
        await waitUntil(() => ui.ready)
      } else setup!.renderer.destroy()
      await Bun.sleep(20)
      expect(signal?.aborted).toBe(true)
      expect(requests).toBe(action === "attach" ? 2 : 1)
      if (action !== "destroy") expect(ui.usagePanel.visible).toBe(false)
    }

    // Ignores in-flight response after Escape and lets newer request supersede it
    {
      const pending: Array<(response: Response) => void> = []
      const { ui } = await mount(() => new Promise((resolve) => pending.push(resolve)))
      await open(ui)
      expect(setup!.captureCharFrame()).toContain("Loading usage")
      await close(ui)
      await open(ui)
      pending[1]!(Response.json(page(12000)))
      await setup!.flush()
      pending[0]!(Response.json(page(9000)))
      await setup!.flush()
      expect(setup!.captureCharFrame()).toContain("In 12,000")
      await close(ui)
      expect(ui.usagePanel.visible).toBe(false)
    }

    // Does not resurrect previous session's panel after attach
    {
      let finish: ((response: Response) => void) | undefined
      let requests = 0
      const { app, ui, client } = await mount(() => {
        requests++
        if (requests === 1) return new Promise((resolve) => { finish = resolve })
        return Promise.resolve(Response.json({ schemaVersion: 3, projection: "events", events: [] }))
      })
      await open(ui)
      client.attach("other-chat")
      app.accept({ event: "attached", chat_id: "other-chat" })
      finish!(Response.json(page()))
      await setup!.flush()
      expect(ui.usagePanel.visible).toBe(false)
      expect(setup!.captureCharFrame()).not.toContain("Context 9k")
      await open(ui)
      expect(setup!.captureCharFrame()).toContain("No model-call usage available yet")
    }
  })
})
