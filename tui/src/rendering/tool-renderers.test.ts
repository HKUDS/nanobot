import { describe, expect, test } from "bun:test"

import { mergeToolEvent, renderToolEvent } from "./tool-renderers"

describe("tool renderers", () => {
  test("renders rg search phases, regex/empty arguments, and retains merged start arguments", () => {
    const start = { name: "rg", phase: "start", arguments: { args: ["-n", "hello world", "src"] } }
    expect(renderToolEvent(start)).toBe('  › Searching files  -n "hello world" src')
    expect(renderToolEvent(mergeToolEvent(start, { name: "rg", phase: "end", result: "src/a:1:hello world" })))
      .toBe('  ✓ Searched files  -n "hello world" src')
    expect(renderToolEvent({ name: "rg", phase: "error", error: "invalid regex" }))
      .toBe("  × Search failed  invalid regex")
    expect(renderToolEvent({ name: "rg", phase: "end", arguments: { args: [String.raw`resolve\(`, ""] } }))
      .toBe('  ✓ Searched files  resolve\\( ""')

    const event = mergeToolEvent(
      { call_id: "exec-1", phase: "start", name: "exec", arguments: { cmd: "git status" } },
      { call_id: "exec-1", phase: "end", name: "exec", result: { output: "clean" } },
    )
    expect(renderToolEvent(event)).toBe("  ✓ Ran  git status")
  })

  test("formats file, web, verification, edit, workspace-relative paths, and subagent delegation", () => {
    expect(renderToolEvent({ phase: "end", name: "read_file", arguments: { path: "README.md" } }))
      .toBe("  ✓ Read  README.md")
    expect(renderToolEvent({ phase: "start", name: "web_search", arguments: { query: "nanobot" } }))
      .toBe("  › Search web  nanobot")
    expect(renderToolEvent({ phase: "error", name: "web_fetch", error: "timeout" }))
      .toBe("  × Fetch  timeout")

    expect(renderToolEvent({ phase: "end", name: "exec", arguments: { cmd: "bun test" } }))
      .toBe("  ✓ Testing  bun test")
    expect(renderToolEvent({ phase: "end", name: "apply_patch", arguments: { path: "app.ts" } }))
      .toBe("  ✓ Edited  app.ts")

    const workspace = String.raw`C:\workspace\nanobot`
    expect(renderToolEvent({
      phase: "end",
      name: "read_file",
      arguments: { path: String.raw`C:\workspace\nanobot\tui\src\app.ts` },
    }, { workspace })).toBe("  ✓ Read  tui/src/app.ts")
    expect(renderToolEvent({
      phase: "end",
      name: "read_file",
      arguments: {
        path: String.raw`C:\workspace\nanobot\.worktrees\feature\nanobot\providers\fallback_provider.py`,
      },
    }, { workspace })).toBe("  ✓ Read  …/feature/nanobot/providers/fallback_provider.py")

    expect(renderToolEvent({
      phase: "end",
      name: "spawn",
      arguments: { task: "Simplify the fallback provider implementation" },
    })).toBe("  ✓ Delegated  Simplify the fallback provider implementation")
  })

  test("formats clock read, wait, early wakeup, and error phases with local time", () => {
    const readDate = new Date(2026, 11, 18, 17, 52, 12)
    const utc = `${readDate.toISOString().slice(0, 19).replace("T", " ")} UTC`
    expect(renderToolEvent({ phase: "start", name: "clock", arguments: {} }))
      .toBe("  › Checking time")
    expect(renderToolEvent({
      phase: "end",
      name: "clock",
      arguments: {},
      result: utc,
    })).toBe("  ✓ Checked time  17:52:12")

    expect(renderToolEvent({ phase: "start", name: "clock", arguments: { sleep_seconds: 30 } }))
      .toBe("  › Waiting  30s")
    expect(renderToolEvent({
      phase: "end",
      name: "clock",
      arguments: { sleep_seconds: 30 },
      result: utc,
      elapsed_ms: 30_000,
    })).toBe("  ✓ Waited  30s")
    expect(renderToolEvent({
      phase: "end",
      name: "clock",
      arguments: { sleep_seconds: 60 },
      result: `Interrupted by pending input at ${utc}`,
      elapsed_ms: 8_140,
    })).toBe("  ✓ Wait interrupted  8s")
    expect(renderToolEvent({
      phase: "error",
      name: "clock",
      arguments: { sleep_seconds: 9999 },
      error: "sleep_seconds must be <= 3600",
    })).toBe("  × Wait failed  sleep_seconds must be <= 3600")
  })
})
