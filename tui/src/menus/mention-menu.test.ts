import { describe, expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"

import { MentionMenu, agentMentions, insertMention, mentionOptions, mentionQuery } from "./mention-menu"
import type { MentionCandidate } from "../client"

const candidates: MentionCandidate[] = [
  { kind: "cli", name: "github", displayName: "GitHub", description: "CLI" },
  { kind: "mcp", name: "linear", displayName: "Linear", description: "MCP" },
  {
    kind: "session",
    name: "luma",
    displayName: "Release plan",
    description: "Session",
    session: { id: "handle_release", name: "luma", session_key: "websocket:release", title: "Release plan" },
  },
]

describe("mention projection", () => {
  test("reserves handles and tools and inserts agent text without projecting agent metadata", () => {
    const profiles = ["小明", "LuMa", "github", "linear", "luma.bot", "old"].map((name) => ({
      name, description: "", archived: name === "old",
    }))
    const agents = agentMentions(profiles, candidates, false)
    expect(agents.map((item) => item.name)).toEqual(["小明", "[LuMa]", "[github]", "[linear]", "[luma.bot]"])
    expect(insertMention("@小", agents[0]!, mentionQuery("@小", 2)!)).toEqual({ value: "@小明 ", cursor: 4 })
    const text = insertMention("@lu review", agents[1]!, mentionQuery("@lu review", 3)!).value
    expect(text).toBe("@[LuMa] review")
    expect(mentionOptions(text, [...candidates, ...agents])).toEqual({ cliApps: [], mcpPresets: [], sessionMentions: [] })
    expect(mentionOptions("@luma review", [...candidates, ...agents]).sessionMentions).toEqual([candidates[2]!.session!])
    const bracketed = agentMentions(profiles, candidates, true)
    expect(insertMention("@[小", bracketed[0]!, mentionQuery("@[小", 3)!).value).toBe("@[小明] ")
    expect(insertMention("@[lu] ask", bracketed[1]!, mentionQuery("@[lu] ask", 4)!).value).toBe("@[LuMa] ask")
    expect(mentionQuery("ask @[小", 7)).toBeNull()
  })

  test("renders agent mention rows cleanly with or without a description", async () => {
    const setup = await createTestRenderer({ width: 60, height: 10, screenMode: "alternate-screen" })
    try {
      const menu = new MentionMenu(setup.renderer, { text: "#FFFFFF", muted: "#999999", border: "#555555" })
      setup.renderer.root.add(menu.root)
      menu.show([
        { kind: "agent", name: "luma", displayName: "luma", description: "  Review\ncode  " },
        { kind: "agent", name: "nanobot", displayName: "nanobot", description: "   " },
      ], "", 4)
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame).toContain("› @luma  agent  Review code")
      expect(frame).toContain("  @nanobot  agent")
      expect(frame).not.toContain("@nanobot  agent  │")
    } finally {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    }
  })

  test("queries, inserts, disambiguates aliases, and projects mentions onto gateway metadata lanes", () => {
    const value = "ask @lu about this"
    const query = mentionQuery(value, 7)
    expect(query).toEqual({ query: "lu", start: 4, end: 7 })
    expect(insertMention(value, candidates[2]!, query!).value).toBe("ask @luma about this")

    const aliased = mentionOptions("use @github-2", [{
      kind: "mcp",
      name: "github-2",
      targetName: "github",
      displayName: "GitHub MCP",
      description: "MCP server",
    }])
    expect(aliased.mcpPresets).toEqual([{ name: "github" }])

    const colliding: MentionCandidate[] = [
      candidates[2]!,
      { kind: "cli", name: "luma-2", targetName: "luma", displayName: "Luma CLI", description: "CLI" },
      { kind: "mcp", name: "luma-3", targetName: "luma", displayName: "Luma MCP", description: "MCP" },
    ]
    expect(mentionOptions("ask @LUMA", colliding)).toEqual({
      cliApps: [],
      mcpPresets: [],
      sessionMentions: [candidates[2]!.session!],
    })
    expect(mentionOptions("use @luma-2 and @luma-3", colliding)).toEqual({
      cliApps: [{ name: "luma" }],
      mcpPresets: [{ name: "luma" }],
      sessionMentions: [],
    })

    expect(mentionOptions("Use @github with @linear and @luma", candidates)).toEqual({
      cliApps: [{ name: "github" }],
      mcpPresets: [{ name: "linear" }],
      sessionMentions: [{
        id: "handle_release",
        name: "luma",
        session_key: "websocket:release",
        title: "Release plan",
      }],
    })
  })
})
