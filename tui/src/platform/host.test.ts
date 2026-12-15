import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"

import {
  configureOpenTuiEnvironment,
  createTuiHost,
} from "./host"

async function settle(): Promise<void> {
  await Bun.sleep(0)
  await Bun.sleep(0)
}

describe("TUI host integration", () => {
  test("configures OpenTUI environment and emits OSC 7501/7577 terminal status and signed resume records", () => {
    // OpenTUI explicit-width probe defaults and overrides
    const winEnv: Record<string, string | undefined> = {}
    configureOpenTuiEnvironment(winEnv, "win32")
    expect(winEnv.OPENTUI_FORCE_EXPLICIT_WIDTH).toBe("false")

    const overridden = { OPENTUI_FORCE_EXPLICIT_WIDTH: "true" }
    const nonWindows: Record<string, string | undefined> = {}
    configureOpenTuiEnvironment(overridden, "win32")
    configureOpenTuiEnvironment(nonWindows, "linux")
    expect(overridden.OPENTUI_FORCE_EXPLICIT_WIDTH).toBe("true")
    expect(nonWindows.OPENTUI_FORCE_EXPLICIT_WIDTH).toBeUndefined()

    // OSC 7501 status reporting and release
    const statusFrames: string[] = []
    const statusHost = createTuiHost({}, undefined, { isTTY: true, write: (frame) => statusFrames.push(frame) })
    statusHost.reportStatus("working")
    statusHost.reportStatus("error")
    statusHost.release()
    statusHost.reportStatus("idle")
    statusHost.release()
    expect(statusFrames).toEqual([
      "\x1b]7501;state=working:app=nanobot\x1b\\",
      "\x1b]7501;state=error:app=nanobot\x1b\\",
      "\x1b]7501;state=clear\x1b\\",
    ])

    // OSC 7577 signed local resume argv and clearing oversized/obsolete records
    const resumeFrames: string[] = []
    const token = "test-pane-token"
    const args = ["agent", "--workspace", "/work/项目 A"]
    const resumeEnv = { NANOBOT_TUI_RESUME_ARGS: JSON.stringify(args), OSC7577_TOKEN: token }
    const resumeHost = createTuiHost(resumeEnv, undefined, { isTTY: true, write: frame => resumeFrames.push(frame) })
    expect(resumeEnv.OSC7577_TOKEN).toBeUndefined()
    resumeHost.reportSession("chat-1")
    resumeHost.reportSession("x".repeat(2048))
    resumeHost.reportSession(null)
    expect(resumeFrames).toHaveLength(2)
    const encode = (text: string) => Buffer.from(text).toString("base64")
    const argv = ["nanobot", ...args, "--session", "websocket:chat-1"].map(encode).join(",")
    const expected = [`argv=${argv}:cwd=${encode(process.cwd())}`, "clear=1"]
    resumeFrames.forEach((raw, index) => {
      const time = Number(/:time=(\d+):/.exec(raw)?.[1])
      expect(Math.abs(Date.now() / 1000 - time)).toBeLessThan(3)
      const body = `pid=${process.ppid}:time=${time}:${expected[index]}`
      const mac = createHash("sha256").update(`${body}:${token}`).digest("hex")
      expect(raw).toBe(`\x1b]7577;${body}:mac=${mac}\x1b\\`)
    })

    // No session reports without a TTY, pane token, or local launcher selectors
    const fullEnv = { OSC7577_TOKEN: "pane", NANOBOT_TUI_RESUME_ARGS: '["agent"]' }
    for (const [environment, isTTY] of [[fullEnv, false], [{ OSC7577_TOKEN: "pane" }, true],
      [{ NANOBOT_TUI_RESUME_ARGS: '["agent"]' }, true]] as const) {
      const host = createTuiHost({ ...environment }, undefined, { isTTY, write: () => { throw Error("unexpected report") } })
      host.reportSession("chat")
      host.reportSession(null)
    }
  })

  test("reports normalized Herdr pane metadata changes while staying silent in standalone or partial terminals", async () => {
    const silentCommands: string[][] = []
    const recordSilent = async (command: readonly string[]) => { silentCommands.push([...command]) }
    for (const environment of [{}, { HERDR_ENV: "1" }, { HERDR_PANE_ID: "w1:p2" }]) {
      const host = createTuiHost(environment, recordSilent)
      host.reportTitle("task")
      host.release()
    }
    await settle()
    expect(silentCommands).toEqual([])

    const commands: string[][] = []
    const host = createTuiHost(
      { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p2", HERDR_BIN_PATH: "/bin/herdr" },
      async (command) => { commands.push([...command]) },
    )

    host.reportTitle("  Fix\nHerdr  integration ")
    host.reportTitle("Fix Herdr integration")
    host.reportTitle("Review results")
    host.release()
    host.reportTitle("ignored after release")
    await settle()

    expect(commands).toEqual([
      [
        "/bin/herdr", "pane", "report-metadata", "w1:p2",
        "--source", "nanobot:tui:metadata", "--seq", "1",
        "--title", "Fix Herdr integration",
      ],
      [
        "/bin/herdr", "pane", "report-metadata", "w1:p2",
        "--source", "nanobot:tui:metadata", "--seq", "2",
        "--title", "Review results",
      ],
      [
        "/bin/herdr", "pane", "report-metadata", "w1:p2",
        "--source", "nanobot:tui:metadata", "--seq", "3", "--clear-title",
      ],
    ])
  })
})
