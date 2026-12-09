import { afterEach, expect, test } from "bun:test"
import type { TextareaRenderable } from "@opentui/core"
import { createTestRenderer, MockTreeSitterClient, type TestRendererSetup } from "@opentui/core/testing"
import { NanobotTui } from "./app"
import { client, occurrences, options, waitUntil } from "./test-support"

let setup: TestRendererSetup | undefined
const originalFetch = globalThis.fetch
function cleanup() {
  if (setup && !setup.renderer.isDestroyed) setup.renderer.destroy()
  setup = undefined
  globalThis.fetch = originalFetch
}
afterEach(cleanup)

async function openChat(replace = async (_source: string, _text: string, _turn: string) => {}) {
  cleanup()
  setup = await createTestRenderer({ width: 80, height: 24, screenMode: "alternate-screen" })
  const sent: string[] = []
  const app = NanobotTui.mount(setup.renderer, { ...options, apiUrl: "http://fixture", apiToken: "token" }, { ...client(sent), editMessage: replace },
    new MockTreeSitterClient({ autoResolveTimeout: 0 }))
  app.accept({ event: "attached", chat_id: "chat" })
  const ui = app as unknown as { ready: boolean; composer: TextareaRenderable; status: { plainText: string } }
  await waitUntil(() => ui.ready)
  return { app, ui, sent, keys: setup.mockInput, setup }
}

test("edits inputs by identity, ignores drafts/busy/menu Esc, and renders regenerated replies once", async () => {
  // Edits selected input by identity without resending as a new message
  {
    const edits: Array<[string, string, string]> = []
    let reject = true
    const { app, ui, sent, keys } = await openChat(async (...args) => {
      edits.push(args)
      if (reject) throw new Error("edit_session_busy")
    })
    ui.composer.setText("same prompt")
    keys.pressEnter()
    await waitUntil(() => sent.length === 1)
    app.accept({ event: "message_accepted", chat_id: "chat", turn_id: "turn" })
    app.accept({ event: "turn_end", chat_id: "chat", turn_id: "turn" })
    app.accept({ event: "user_message", chat_id: "chat", starts_turn: false,
      text: "same prompt", turn_id: "peer", editSourceId: "input:peer" })
    app.accept({ event: "user_message", chat_id: "chat", starts_turn: false, text: "/stop" })
    keys.pressEscape()
    keys.pressEscape()
    await waitUntil(() => ui.composer.placeholder === "Select a message to edit")
    keys.pressEnter()
    expect(ui.composer.plainText).toBe("same prompt")
    keys.pressEscape()
    await waitUntil(() => ui.composer.plainText === "")
    expect(edits).toBeEmpty()

    keys.pressEscape()
    await Bun.sleep(60)
    keys.pressEscape()
    await waitUntil(() => ui.composer.placeholder === "Select a message to edit")
    keys.pressArrow("up")
    keys.pressEnter()
    ui.composer.setText("changed\nmessage")
    keys.pressEnter()
    await waitUntil(() => ui.status.plainText.includes("Wait for the current turn"))
    expect(ui.composer.plainText).toBe("changed\nmessage")
    reject = false
    app.accept({ event: "user_message", chat_id: "chat", starts_turn: true, turn_id: "remote", text: "another task" })
    keys.pressEnter()
    await waitUntil(() => ui.status.plainText.includes("Wait until the chat is ready"))
    expect(edits).toHaveLength(1)
    expect(ui.composer.plainText).toBe("changed\nmessage")
    app.accept({ event: "turn_end", chat_id: "chat", turn_id: "remote" })
    keys.pressEnter()
    await waitUntil(() => edits.length === 2 && ui.composer.plainText === "")
    expect(edits[0]?.slice(0, 2)).toEqual(["user:turn", "changed\nmessage"])
    expect(edits[1]).toEqual(edits[0])
    expect(sent).toEqual(["same prompt"])
  }

  // Does not consume drafts, busy-turn keys, or Esc used to dismiss a menu
  {
    const { app, keys, ui } = await openChat()
    app.accept({ event: "user_message", chat_id: "chat", starts_turn: true,
      turn_id: "old", text: "question", editSourceId: "user:old" })
    keys.pressEscape(); keys.pressEscape()
    await Bun.sleep(60)
    expect(ui.composer.placeholder).not.toBe("Select a message to edit")
    app.accept({ event: "turn_end", chat_id: "chat", turn_id: "old" })
    ui.composer.setText("/")
    keys.pressEscape()
    await Bun.sleep(60)
    ui.composer.setText("")
    keys.pressEscape()
    await Bun.sleep(60)
    expect(ui.composer.placeholder).not.toBe("Select a message to edit")
    await keys.typeText("draft")
    keys.pressEscape(); keys.pressEscape()
    await Bun.sleep(60)
    expect(ui.composer.plainText).toBe("draft")
    ui.composer.setText("")
    keys.pressEscape(); keys.pressEscape()
    await waitUntil(() => ui.composer.placeholder === "Select a message to edit")
    app.accept({ event: "user_message", chat_id: "chat", starts_turn: true, turn_id: "peer", text: "another task" })
    expect(ui.composer.placeholder).not.toBe("Select a message to edit")
  }

  // Fast regenerated reply renders once when its stream overlaps refreshed history
  {
    const { app, ui, setup: currentSetup } = await openChat()
    app.accept({ event: "user_message", chat_id: "chat", text: "discard this suffix", starts_turn: false })
    const events = [
      { event: "user_message", chat_id: "chat", text: "replacement", turn_id: "edit", starts_turn: true },
      { event: "stream_end", chat_id: "chat", text: "new answer", turn_id: "edit" },
    ]
    globalThis.fetch = Object.assign(async (url: RequestInfo | URL) => Response.json({
      schemaVersion: 3, projection: "events",
      ...(String(url).includes("before=older") ? { events } : {
        events: events.slice(1), page: { has_more_before: true, before_cursor: "older" },
      }),
    }), { preconnect: originalFetch.preconnect })
    app.accept({ event: "history_invalidated", chat_id: "chat" })
    app.accept({ event: "message", chat_id: "chat", side_channel: true, text: "command reply", turn_id: "command" })
    app.accept({ event: "user_message", chat_id: "chat", starts_turn: false, text: "steering", turn_id: "steer", active_turn_id: "edit" })
    app.accept({ event: "delta", chat_id: "chat", text: "new answer", turn_id: "edit" })
    app.accept({ event: "turn_end", chat_id: "chat", turn_id: "edit" })
    await waitUntil(() => ui.ready && ui.status.plainText.startsWith("Ready"))
    await currentSetup.flush()
    const frame = currentSetup.captureCharFrame()
    expect(frame).not.toContain("discard this suffix")
    expect(frame).toContain("replacement")
    expect(frame).toContain("command reply")
    expect(frame).toContain("steering")
    expect(occurrences(frame, "new answer")).toBe(1)
  }
})
