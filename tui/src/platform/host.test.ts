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
  test("disables the explicit-width probe on Windows", () => {
    const environment: Record<string, string | undefined> = {}

    configureOpenTuiEnvironment(environment, "win32")

    expect(environment.OPENTUI_FORCE_EXPLICIT_WIDTH).toBe("false")
  })

  test("preserves explicit probe choices and leaves other platforms unchanged", () => {
    const overridden = {
      OPENTUI_FORCE_EXPLICIT_WIDTH: "true",
    }
    const nonWindows: Record<string, string | undefined> = {}

    configureOpenTuiEnvironment(overridden, "win32")
    configureOpenTuiEnvironment(nonWindows, "linux")

    expect(overridden.OPENTUI_FORCE_EXPLICIT_WIDTH).toBe("true")
    expect(nonWindows.OPENTUI_FORCE_EXPLICIT_WIDTH).toBeUndefined()
  })

  test("standalone and partially configured terminals never report or clear pane metadata", async () => {
    const commands: string[][] = []
    const run = async (command: readonly string[]) => { commands.push([...command]) }

    for (const environment of [{}, { HERDR_ENV: "1" }, { HERDR_PANE_ID: "w1:p2" }]) {
      const host = createTuiHost(environment, run)
      host.reportTitle("task")
      host.release()
    }
    await settle()

    expect(commands).toEqual([])
  })

  test("reports the whole pane via OSC 7501 and clears the root record on release", () => {
    const frames: string[] = []
    const host = createTuiHost({}, undefined, { isTTY: true, write: (frame) => frames.push(frame) })
    host.reportStatus("working")
    host.reportStatus("error")
    host.release()
    host.reportStatus("idle")
    host.release()
    expect(frames).toEqual([
      "\x1b]7501;state=working:app=nanobot\x1b\\",
      "\x1b]7501;state=error:app=nanobot\x1b\\",
      "\x1b]7501;state=clear\x1b\\",
    ])
  })

  test("signs local resume argv and clears an obsolete record when its replacement cannot fit", () => {
    const frames: string[] = []
    const token = "test-pane-token"
    const args = ["agent", "--workspace", "/work/项目 A"]
    const env = { NANOBOT_TUI_RESUME_ARGS: JSON.stringify(args), OSC7577_TOKEN: token }
    const host = createTuiHost(env, undefined, { isTTY: true, write: frame => frames.push(frame) })
    expect(env.OSC7577_TOKEN).toBeUndefined()
    host.reportSession("chat-1")
    host.reportSession("x".repeat(2048))
    host.reportSession(null)
    expect(frames).toHaveLength(2)
    const encode = (text: string) => Buffer.from(text).toString("base64")
    const argv = ["nanobot", ...args, "--session", "websocket:chat-1"].map(encode).join(",")
    const expected = [`argv=${argv}:cwd=${encode(process.cwd())}`, "clear=1"]
    frames.forEach((raw, index) => {
      const time = Number(/:time=(\d+):/.exec(raw)?.[1])
      expect(Math.abs(Date.now() / 1000 - time)).toBeLessThan(3)
      const body = `pid=${process.ppid}:time=${time}:${expected[index]}`
      const mac = createHash("sha256").update(`${body}:${token}`).digest("hex")
      expect(raw).toBe(`\x1b]7577;${body}:mac=${mac}\x1b\\`)
    })
  })

  test("reports nothing without a terminal, a pane token, or local launcher selectors", () => {
    const env = { OSC7577_TOKEN: "pane", NANOBOT_TUI_RESUME_ARGS: '["agent"]' }
    for (const [environment, isTTY] of [[env, false], [{ OSC7577_TOKEN: "pane" }, true],
      [{ NANOBOT_TUI_RESUME_ARGS: '["agent"]' }, true]] as const) {
      const host = createTuiHost({ ...environment }, undefined, { isTTY, write: () => { throw Error("unexpected report") } })
      host.reportSession("chat")
      host.reportSession(null)
    }
  })

  test("reports only normalized pane title changes and clears the title on release", async () => {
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
