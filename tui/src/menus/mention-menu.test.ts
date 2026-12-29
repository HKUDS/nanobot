import { describe, expect, test } from "bun:test"
import { TextRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"

import { MentionMenu, insertMention, mentionOptions, mentionQuery } from "./mention-menu"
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

  test("selects clicked mention rows via onSelect", async () => {
    const setup = await createTestRenderer({ width: 72, height: 16, screenMode: "alternate-screen" })
    try {
      const picked: MentionCandidate[] = []
      const menu = new MentionMenu(setup.renderer, {
        text: "#FFFFFF",
        muted: "#999999",
        border: "#555555",
      }, (candidate) => {
        picked.push(candidate)
      })
      setup.renderer.root.add(menu.root)
      menu.show(candidates, "", 6)
      await setup.renderOnce()

      const rows = menu.root.getChildren() as TextRenderable[]
      const linear = rows.find((row) => row.plainText.includes("@linear"))
      if (!linear) throw new Error("@linear row was not rendered")
      await setup.mockMouse.click(linear.x + 2, linear.y)
      expect(picked).toEqual([candidates[1]!])
    } finally {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    }
  })
})
