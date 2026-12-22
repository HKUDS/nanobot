import { afterEach, describe, expect, test } from "bun:test"
import type { TextareaRenderable } from "@opentui/core"
import { MockTreeSitterClient, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"

import type { AgentDirectory, AgentProfile, MentionCandidate, MessageOptions } from "../client"
import type { AgentMenu } from "../menus/agent-menu"
import { NanobotTui } from "./app"
import { client, options, waitUntil } from "./test-support"

const profile: AgentProfile = {
  id: "writer", name: "luma", description: "Review code", instructions: "Check tests",
  workspace: null, model_preset: null, archived: false, disabled_tools: [], disabled_skills: [],
  allow_remote: false, share_user: false,
}
const catalog: AgentDirectory = {
  agents: [{ ...profile, id: "default", name: "nanobot", description: "" }, profile,
    { ...profile, id: "editor", name: "小明" }, { ...profile, id: "old", name: "past", archived: true }],
  default_id: "default",
  sessions: [{
    session_key: "websocket:work:123", agent_id: profile.id, title: "Release checklist", agent_home: false,
    delegated_from: "websocket:plan", agent_ref: "release", status: "active", updated_at: "2026-08-11T12:00:00Z",
  }],
}

let setup: TestRendererSetup | undefined
afterEach(() => {
  if (setup && !setup.renderer.isDestroyed) setup.renderer.destroy()
  setup = undefined
})

async function mount(
  respond: (action: string, payload: Record<string, unknown>) => unknown = () => catalog,
  width = 90,
) {
  const s = await createTestRenderer({ width, height: 24, screenMode: "alternate-screen" })
  setup = s
  const sent: string[] = []
  const attached: string[] = []
  const sentOptions: MessageOptions[] = []
  const calls: [string, Record<string, unknown>][] = []
  const app = NanobotTui.mount(s.renderer, options, {
    ...client(sent, attached, [], sentOptions),
    async requestMutation<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      calls.push([action, payload])
      return await respond(action, payload) as T
    },
  }, new MockTreeSitterClient({ autoResolveTimeout: 0 }))
  app.accept({ event: "attached", chat_id: "chat" })
  const ui = app as unknown as {
    ready: boolean
    submitPending: boolean
    composer: TextareaRenderable
    agentMenu: AgentMenu
    mentionCandidates: MentionCandidate[]
  }
  await waitUntil(() => ui.ready)
  const submit = async (value?: string) => {
    if (value !== undefined) ui.composer.setText(value)
    ui.composer.submit()
    await waitUntil(() => !ui.submitPending)
    await s.renderOnce()
    return s.captureCharFrame()
  }
  return { s, ui, app, sent, sentOptions, attached, calls, submit }
}

describe("TUI named agents", () => {
  for (const mode of ["home", "new"] as const) {
    test(`opens the agent's ${mode} chat as a regular session without sending a prompt`, async () => {
      const { s, ui, submit, calls, sent, attached } = await mount((action) => action === "agents.open"
        ? { session_key: "websocket:chosen" } : catalog)
      const directory = await submit("/agents")
      expect(directory).toContain("nanobot  (default)")
      expect(directory).toContain("past  (archived)")
      expect(directory).toContain("Review code")
      const menu = await submit("luma")
      expect(menu).toContain("Open home chat")
      expect(menu).toContain("New chat")
      expect(menu).toContain("[active]  Release checklist")
      if (mode === "new") s.mockInput.pressArrow("down")
      await submit()
      expect(calls).toEqual([["agents.list", {}], ["agents.open", { agent_id: "writer", mode }]])
      expect(attached).toEqual(["chosen"])
      expect(ui.composer.placeholder).toBe("Ask luma anything")
      expect(sent).toEqual([])
    })
  }

  test("opens delegated work directly while another turn runs without queueing the filter", async () => {
    const { app, s, submit, sent, calls, attached } = await mount()
    app.accept({ event: "user_message", chat_id: "chat", text: "start", turn_id: "turn", starts_turn: true })
    const directory = await submit("/agents")
    expect(directory).toContain("[active]  luma  Release checklist")
    expect(directory).toContain("from websocket:plan")
    await s.mockInput.typeText("luma active")
    s.mockInput.pressTab()
    await submit()
    expect(calls).toEqual([["agents.list", {}]])
    expect(attached).toEqual(["work:123"])
    expect(sent).toEqual([])
    expect(app).toMatchObject({ activeTurn: false })
  })

  test("creates and edits using partial saves, sets the default and confirms stop and archive", async () => {
    const { s, ui, calls, sent, submit } = await mount((action, payload) => {
      if (action === "agents.stop") return { stopped: true }
      if (action === "agents.default") return { default_id: "writer" }
      if (action === "agents.save") {
        if ((payload.agent as Partial<AgentProfile>).name === "bad name") throw new Error("Invalid name")
        return { agent: profile }
      }
      return catalog
    })
    await submit("/agents")
    await submit("Create agent")
    expect(await submit("bad name")).toContain("Invalid name")
    expect(ui.composer.plainText).toBe("bad name")
    await submit("luma")
    await submit("Manage")
    await submit("instructions")
    expect(ui.composer.plainText).toBe("Check tests")
    await submit("@luma\n/check files")
    await submit("Set as default")
    await submit("luma")
    await submit("Stop Release")
    s.mockInput.pressEscape()
    await waitUntil(() => ui.agentMenu.root.title?.trim() === "luma")
    expect(calls.some(([action]) => action === "agents.stop")).toBeFalse()
    await submit("Stop Release")
    await submit()
    await submit("Manage")
    await submit("Archive")
    await submit()
    expect(calls.filter(([action]) => action !== "agents.list")).toEqual([
      ["agents.save", { agent: { name: "bad name" } }],
      ["agents.save", { agent: { name: "luma" } }],
      ["agents.save", { agent: { id: "writer", instructions: "@luma\n/check files" } }],
      ["agents.default", { agent_id: "writer" }],
      ["agents.stop", { session_key: "websocket:work:123" }],
      ["agents.save", { agent: { id: "writer", archived: true } }],
    ])
    expect(sent).toEqual([])
  })

  test("edits restrictions without changing other fields and requires confirmation for IM access", async () => {
    const { calls, submit } = await mount((action) => action === "agents.save" ? { agent: profile } : catalog)
    await submit("/agents")
    await submit("luma")
    await submit("Manage")
    await submit("Disabled tools")
    await submit("exec\nwrite_file")
    await submit("Manage")
    expect(await submit("Enable IM")).toContain("Confirm")
    expect(calls.filter(([action]) => action === "agents.save")).toEqual([
      ["agents.save", { agent: { id: "writer", disabled_tools: ["exec", "write_file"] } }],
    ])
    await submit()
    expect(calls.at(-2)).toEqual(["agents.save", { agent: { id: "writer", allow_remote: true } }])
  })

  test("rejects non-WebSocket targets and ignores late opens after Escape", async () => {
    let resolve!: (value: unknown) => void
    const pending = new Promise((done) => { resolve = done })
    const { submit, ui, s, attached } = await mount((action, payload) => action !== "agents.open" ? catalog
      : payload.mode === "home" ? { session_key: "other:chat" } : pending)
    await submit("/agents")
    await submit("luma")
    expect(await submit()).toContain("Invalid agent session")
    await submit("New chat")
    s.mockInput.pressEscape()
    await waitUntil(() => !ui.agentMenu.visible)
    ui.composer.setText("next prompt")
    resolve({ session_key: "websocket:late" })
    await s.flush()
    expect(ui.agentMenu.visible).toBeFalse()
    expect(attached).toEqual([])
    expect(ui.composer.plainText).toBe("next prompt")
  })

  test("discovers and completes a Chinese name on a narrow terminal, excluding archived agents", async () => {
    const { s, ui, submit, attached } = await mount(() => catalog, 38)
    expect(await submit("/agents")).toContain("小明")
    expect(await submit("小明")).toContain("Open home chat")
    s.mockInput.pressEscape()
    await waitUntil(() => Boolean(ui.agentMenu.root.title?.includes("Agents")))
    s.mockInput.pressEscape()
    await waitUntil(() => !ui.agentMenu.visible)
    await s.mockInput.typeText("@")
    await s.flush()
    expect(s.captureCharFrame()).toContain("@小明  agent")
    expect(s.captureCharFrame()).not.toContain("@past")
    await s.mockInput.typeText("小")
    await s.flush()
    expect(s.captureCharFrame()).toContain("› @小明  agent")
    s.mockInput.pressTab()
    expect(ui.composer.plainText).toBe("@小明 ")
    expect(attached).toEqual([])
  })

  test("completes only leading agents without replacing a session handle or adding it to the agent request", async () => {
    const { s, ui, calls, sent, sentOptions, submit } = await mount()
    const session = { name: "luma", session_key: "websocket:plan" }
    ui.mentionCandidates = [{ kind: "session", name: "luma", displayName: "The plan", description: "", session }]
    await s.mockInput.typeText("ask @lu")
    await s.flush()
    expect(calls).toHaveLength(0)
    expect(s.captureCharFrame()).not.toContain("@[luma]")
    ui.composer.setText("")
    await s.mockInput.typeText("@lu")
    await s.flush()
    expect(s.captureCharFrame()).toContain("@[luma]  agent")
    s.mockInput.pressTab()
    expect(ui.composer.plainText).toBe("@luma ")
    await submit("@luma read")
    expect(sentOptions[0]?.sessionMentions).toEqual([session])
    await s.mockInput.typeText("@lu")
    await s.flush()
    s.mockInput.pressArrow("down")
    s.mockInput.pressTab()
    expect(ui.composer.plainText).toBe("@[luma] ")
    await s.mockInput.typeText("review")
    await submit()
    expect(sent).toEqual(["@luma read", "@[luma] review"])
    expect(sentOptions[1]?.sessionMentions).toEqual([])
  })
})
