import { afterEach, describe, expect, test } from "bun:test"
import type { TextareaRenderable } from "@opentui/core"
import { MockTreeSitterClient, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"

import type { AgentWorkTask } from "../../../packages/client-events/agents"
import type { AgentDirectory, AgentProfile, MentionCandidate, MessageOptions } from "../client"
import type { AgentMenu } from "../menus/agent-menu"
import { COMPOSER_PLACEHOLDER } from "./layout"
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

  test("creates and edits using partial saves, validates names inline, sets the default and confirms stop and archive", async () => {
    const { s, ui, calls, sent, submit } = await mount((action, payload) => {
      if (action === "agents.stop") return { stopped: true }
      if (action === "agents.default") return { default_id: "writer" }
      if (action === "agents.save") {
        if ((payload.agent as Partial<AgentProfile>).name === "taken") throw new Error("Name already in use")
        return { agent: profile }
      }
      return catalog
    })
    await submit("/agents")
    await submit("Create agent")
    expect(await submit("")).toContain("Enter an agent name")
    expect(await submit("bad name")).toContain("Invalid name")
    expect(ui.composer.plainText).toBe("bad name")
    expect(await submit("@luma")).toContain("Invalid name")
    expect(await submit("lu[ma]")).toContain("Invalid name")
    expect(calls.some(([action]) => action === "agents.save")).toBeFalse()
    expect(await submit("taken")).toContain("Name already in use")
    expect(ui.composer.plainText).toBe("taken")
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
      ["agents.save", { agent: { name: "taken" } }],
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

  test("clears agent placeholder on /sessions, /new-chat and external attach, and restores it when returning", async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith("/api/sessions")) {
        return Promise.resolve(new Response(JSON.stringify({
          sessions: [
            { key: "websocket:chat", title: "Regular chat" },
            { key: "websocket:other", title: "Planning chat" },
            { key: "websocket:chosen", title: "luma" },
          ],
        })))
      }
      if (url.endsWith("/api/webui/sidebar-state")) {
        return Promise.resolve(new Response(JSON.stringify({})))
      }
      return Promise.resolve(new Response(JSON.stringify({
        schemaVersion: 3, projection: "events", events: [], page: { has_more_before: false },
      })))
    }) as typeof fetch

    const s = await createTestRenderer({ width: 90, height: 24, screenMode: "alternate-screen" })
    setup = s
    const attached: string[] = []
    const newChats: string[] = []
    let activeChatId = "chat"
    const base = client([], attached, newChats)
    const app = NanobotTui.mount(s.renderer, { ...options, apiUrl: "http://nanobot.test", apiToken: "secret" }, {
      ...base,
      get activeChatId() { return activeChatId },
      attach(chatId: string) {
        attached.push(chatId)
        activeChatId = chatId
      },
      async requestMutation<T>(action: string): Promise<T> {
        return (action === "agents.open" ? { session_key: "websocket:chosen" } : catalog) as T
      },
    }, new MockTreeSitterClient({ autoResolveTimeout: 0 }))
    const ui = app as unknown as {
      ready: boolean
      submitPending: boolean
      composer: TextareaRenderable
      sessionMenu: { visible: boolean }
    }
    const submit = async (value?: string) => {
      if (value !== undefined) ui.composer.setText(value)
      ui.composer.submit()
      await waitUntil(() => !ui.submitPending)
      await s.renderOnce()
      return s.captureCharFrame()
    }

    try {
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => ui.ready)

      await submit("/agents")
      await submit("luma")
      await submit()
      expect(ui.composer.placeholder).toBe("Ask luma anything")
      app.accept({ event: "attached", chat_id: "chosen" })
      await waitUntil(() => ui.ready)
      expect(ui.composer.placeholder).toBe("Ask luma anything")

      await submit("/sessions")
      await waitUntil(() => ui.sessionMenu.visible)
      await submit("Planning")
      expect(attached.at(-1)).toBe("other")
      expect(ui.composer.placeholder).toBe(COMPOSER_PLACEHOLDER)
      app.accept({ event: "attached", chat_id: "other" })
      await waitUntil(() => ui.ready)
      expect(ui.composer.placeholder).toBe(COMPOSER_PLACEHOLDER)

      await submit("/sessions")
      await waitUntil(() => ui.sessionMenu.visible)
      await submit("luma")
      expect(attached.at(-1)).toBe("chosen")
      expect(ui.composer.placeholder).toBe("Ask luma anything")
      app.accept({ event: "attached", chat_id: "chosen" })
      await waitUntil(() => ui.ready)
      expect(ui.composer.placeholder).toBe("Ask luma anything")

      await submit("/new-chat")
      expect(newChats).toEqual(["new"])
      expect(ui.composer.placeholder).toBe(COMPOSER_PLACEHOLDER)
      app.accept({ event: "attached", chat_id: "fresh-chat" })
      await waitUntil(() => ui.ready)
      expect(ui.composer.placeholder).toBe(COMPOSER_PLACEHOLDER)

      app.accept({ event: "attached", chat_id: "work:123" })
      await waitUntil(() => ui.ready)
      expect(ui.composer.placeholder).toBe("Ask luma anything")
      app.accept({ event: "attached", chat_id: "chat" })
      await waitUntil(() => ui.ready)
      expect(ui.composer.placeholder).toBe(COMPOSER_PLACEHOLDER)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("orders active before archived agents, refreshes, shows explicit On/Off states and validates name edits", async () => {
    const scrambled: AgentDirectory = {
      default_id: "default",
      agents: [
        { ...profile, id: "old", name: "past", archived: true },
        { ...profile, id: "z", name: "zeta", description: "Later" },
        { ...profile, id: "default", name: "nanobot", description: "" },
        { ...profile, id: "a", name: "alpha", allow_remote: true, share_user: true },
      ],
      sessions: [],
    }
    const { s, ui, calls, submit } = await mount((action) => action === "agents.save" ? { agent: scrambled.agents[3]! } : scrambled)
    const directory = await submit("/agents")
    expect(directory).toContain("Work & questions  Reply to questions, view reports")
    expect(directory.indexOf("nanobot  (default)")).toBeLessThan(directory.indexOf("alpha"))
    expect(directory.indexOf("alpha")).toBeLessThan(directory.indexOf("zeta"))
    expect(directory.indexOf("zeta")).toBeLessThan(directory.indexOf("past  (archived)"))
    expect(directory).toContain("Refresh")

    await submit("Refresh")
    expect(calls.filter(([action]) => action === "agents.list")).toHaveLength(2)

    await submit("alpha")
    const manage = await submit("Manage")
    expect(manage).toContain("IM access: On  (Disable IM access)")
    await s.mockInput.typeText("On")
    await s.flush()
    const onRows = s.captureCharFrame()
    expect(onRows).toContain("IM access: On  (Disable IM access)")
    expect(onRows).toContain("User profile: On  (Stop sharing user profile)")
    ui.composer.setText("Status")
    await s.flush()
    expect(s.captureCharFrame()).toContain("Status: Active  (Archive agent)")
    ui.composer.setText("")

    await submit("Name")
    expect(await submit("bad name")).toContain("Invalid name")
    expect(ui.composer.plainText).toBe("bad name")
    expect(calls.some(([action]) => action === "agents.save")).toBeFalse()
    await submit("alpha2")
    expect(calls.filter(([action]) => action === "agents.save")).toEqual([
      ["agents.save", { agent: { id: "a", name: "alpha2" } }],
    ])

    s.mockInput.pressEscape()
    await waitUntil(() => Boolean(ui.agentMenu.root.title?.includes("Agents")))
    await submit("past")
    await submit("Manage")
    await s.mockInput.typeText("Off")
    await s.flush()
    const offRows = s.captureCharFrame()
    expect(offRows).toContain("IM access: Off  (Enable IM access)")
    expect(offRows).toContain("User profile: Off  (Share user profile)")
    ui.composer.setText("Status")
    await s.flush()
    expect(s.captureCharFrame()).toContain("Status: Archived  (Restore agent)")
  })

  test("manages delegated work, pending questions, artifacts, follow-ups, cancel and graceful fallback", async () => {
    const waitingCatalog: AgentDirectory = {
      ...catalog,
      sessions: [{
        ...catalog.sessions[0]!,
        status: "waiting_user",
      }],
    }
    const tasks: AgentWorkTask[] = [
      {
        task_id: "task-active",
        agent_id: profile.id,
        agent_name: "luma",
        source_key: "websocket:plan",
        session_key: "websocket:work:active",
        title: "Windows build",
        status: "active",
        run_id: "run-active",
        updated_at: "2026-08-11T12:05:00Z",
        result: "",
        question: null,
        steps: [{ text: "Compile bundle", status: "active" }],
        artifacts: [],
      },
      {
        task_id: "task-q",
        agent_id: profile.id,
        agent_name: "luma",
        source_key: "websocket:plan",
        session_key: "websocket:work:123",
        title: "Release checklist",
        status: "waiting_user",
        run_id: "run-q",
        updated_at: "2026-08-11T12:00:00Z",
        result: "Checked smoke tests and changelog.",
        question: { id: "q-1", text: "Ship RC1 now?", options: ["Ship RC1", "Wait for QA"] },
        steps: [
          { text: "Verify changelog", status: "done" },
          { text: "Await release decision", status: "active" },
        ],
        artifacts: [{ artifact_id: "art-1", title: "Release notes", created_at: "2026-08-11T11:59:00Z" }],
      },
    ]

    const { s, ui, calls, attached, submit } = await mount((action) => {
      if (action === "agents.work") return { tasks }
      if (action === "agents.artifact") return { content: "# Release RC1\nAll checks passed on Windows and Linux." }
      if (action === "agents.answer" || action === "agents.followup") return { ok: true }
      if (action === "agents.cancel") return { stopped: true }
      return waitingCatalog
    })

    const directory = await submit("/agents")
    expect(directory).toContain("Work & questions  (1 awaiting reply)")
    const workList = await submit("Work & questions")
    expect(workList).toContain("1 awaiting reply")
    expect(workList.indexOf("[question]")).toBeLessThan(workList.indexOf("[active]"))

    const detail = await submit("Release checklist")
    expect(detail).toContain("Question: Ship RC1 now?")
    expect(detail).toContain("Reply #1: Ship RC1")
    expect(detail).toContain("Reply #2: Wait for QA")
    expect(detail).toContain("Artifact: Release notes")

    const artifactView = await submit("Artifact: Release notes")
    expect(artifactView).toContain("# Release RC1")
    expect(artifactView).toContain("All checks passed")
    s.mockInput.pressEscape()
    await waitUntil(() => Boolean(ui.agentMenu.root.title?.includes("Release checklist")))

    const replyPrompt = await submit("Reply with custom answer")
    expect(replyPrompt).toContain("Ship RC1 now?")
    expect(replyPrompt).toContain("enter send")
    expect(ui.composer.placeholder).toBe("Type your answer")
    expect(await submit("   ")).toContain("Enter a reply")
    expect(await submit("Ship after smoke test")).toContain("Reply sent")

    await submit("Release checklist")
    expect(await submit("Reply #1")).toContain("Reply sent")

    await submit("Windows build")
    await submit("Send follow-up")
    expect(await submit("/status")).toContain("cannot start with /")
    expect(await submit("Run installer smoke tests")).toContain("Follow-up sent")

    await submit("Windows build")
    await submit("Cancel task")
    s.mockInput.pressEscape()
    await waitUntil(() => Boolean(ui.agentMenu.root.title?.includes("Windows build")))
    expect(calls.some(([action]) => action === "agents.cancel")).toBeFalse()
    await submit("Cancel task")
    expect(await submit()).toContain("Work stopped")

    await submit("Release checklist")
    await submit("Open source chat")
    expect(attached).toEqual(["plan"])
    expect(ui.composer.placeholder).toBe(COMPOSER_PLACEHOLDER)

    expect(calls.filter(([action]) => !["agents.list", "agents.work"].includes(action))).toEqual([
      ["agents.artifact", { task_id: "task-q", artifact_id: "art-1" }],
      ["agents.answer", { task_id: "task-q", question_id: "q-1", reply: "Ship after smoke test" }],
      ["agents.answer", { task_id: "task-q", question_id: "q-1", reply: "#1" }],
      ["agents.followup", { task_id: "task-active", run_id: "run-active", text: "Run installer smoke tests" }],
      ["agents.cancel", { task_id: "task-active", run_id: "run-active" }],
    ])

    // Gateways/mocks that only stub agents.list degrade gracefully on Work & questions.
    const fallback = await mount(() => catalog)
    await fallback.submit("/agents")
    expect(await fallback.submit("Work & questions")).toContain("unavailable on this gateway")

    // Narrow terminal (width=38): wraps long multi-paragraph ASCII + CJK artifacts, supports PgDn/PgUp,
    // keeps Escape navigation consistent across nested views, updates live pending count on Esc, and closes cleanly on Ctrl+C.
    let answered = false
    const longReport = [
      "Paragraph one covers the Windows installer verification across clean environments.",
      "",
      "",
      "第二段说明中文报告在窄终端下也能按显示宽度自动换行，不会被截断。",
      "",
      "Paragraph three confirms final release artifacts, checksums, and rollout readiness.",
      "Line seven detail alpha",
      "Line eight detail beta",
      "Line nine detail gamma",
      "FINAL_MARKER_BOTTOM",
    ].join("\n")
    const narrow = await mount((action) => {
      if (action === "agents.answer") {
        answered = true
        return { ok: true }
      }
      if (action === "agents.work") {
        return {
          tasks: answered
            ? [{ ...tasks[1]!, status: "active" as const, question: null }, tasks[0]!]
            : tasks,
        }
      }
      if (action === "agents.artifact") return { content: longReport }
      return waitingCatalog
    }, 38)
    const narrowDir = await narrow.submit("/agents")
    expect(narrowDir).toContain("Work & questions  (1 waiting)")
    await narrow.submit("Work & questions")
    await narrow.submit("Release checklist")
    const narrowArtifact = await narrow.submit("Artifact: Release notes")
    expect(narrowArtifact).toContain("Paragraph one covers")
    expect(narrowArtifact.replace(/[│\s]+/gu, "")).toContain("第二段说明中文报告在窄终端下也能按显示宽度自动换行，不会被截断。")
    expect(narrowArtifact).toContain("1–8 of")
    expect(narrowArtifact).not.toContain("FINAL_MARKER_BOTTOM")
    narrow.s.mockInput.pressKey("\u001B[6~")
    narrow.s.mockInput.pressKey("\u001B[6~")
    narrow.s.mockInput.pressKey("\u001B[6~")
    narrow.s.mockInput.pressKey("\u001B[6~")
    await narrow.s.flush()
    const scrolledArtifact = narrow.s.captureCharFrame()
    expect(scrolledArtifact).toContain("FINAL_MARKER_BOTTOM")
    expect(scrolledArtifact).toContain("› ← Back")
    narrow.s.mockInput.pressKey("\u001B[5~")
    narrow.s.mockInput.pressKey("\u001B[5~")
    narrow.s.mockInput.pressKey("\u001B[5~")
    narrow.s.mockInput.pressKey("\u001B[5~")
    await narrow.s.flush()
    expect(narrow.s.captureCharFrame()).toContain("› Paragraph one covers")

    // Nested Escape navigation: artifact -> task -> custom reply -> task -> answer #1 -> work -> directory (live updated count!)
    narrow.s.mockInput.pressEscape()
    await waitUntil(() => Boolean(narrow.ui.agentMenu.root.title?.includes("[awaiting reply]")))
    await narrow.submit("Reply with custom answer")
    await waitUntil(() => Boolean(narrow.ui.agentMenu.root.title?.includes("Answer")))
    narrow.ui.composer.setText("draft reply")
    narrow.s.mockInput.pressEscape()
    await waitUntil(() => Boolean(narrow.ui.agentMenu.root.title?.includes("[awaiting reply]")))
    expect(narrow.ui.composer.plainText).toBe("")
    expect(await narrow.submit("Reply #1")).toContain("Reply sent")
    narrow.s.mockInput.pressEscape()
    await waitUntil(() => Boolean(narrow.ui.agentMenu.root.title?.includes("Agents")))
    await narrow.s.renderOnce()
    const refreshedDir = narrow.s.captureCharFrame()
    expect(refreshedDir).toContain("Work & questions  (2 active)")
    expect(refreshedDir).not.toContain("(1 waiting)")

    // Ctrl+C from deep inside a reply screen closes cleanly without leaking draft text.
    await narrow.submit("Work & questions")
    await narrow.submit("Windows build")
    await narrow.submit("Send follow-up")
    await waitUntil(() => Boolean(narrow.ui.agentMenu.root.title?.includes("Follow-up")))
    narrow.ui.composer.setText("abandoned follow-up")
    narrow.s.mockInput.pressCtrlC()
    await waitUntil(() => !narrow.ui.agentMenu.visible)
    expect(narrow.ui.composer.plainText).toBe("")
  })

  test("sends unmatched leading @mentions on Enter instead of swallowing input", async () => {
    const { s, sent, submit } = await mount()
    await s.mockInput.typeText("@unknown")
    await s.flush()
    expect(s.captureCharFrame()).toContain("No matching mentions")
    await submit()
    expect(sent).toEqual(["@unknown"])
  })
})
