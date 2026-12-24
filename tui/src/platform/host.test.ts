import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import net from "node:net"

import { desktopConnectionSource } from "./desktop"
import {
  configureOpenTuiEnvironment,
  createTuiHost,
} from "./host"
import { isLoopbackUrl, listenForSetupCallback } from "./setup-callback"

async function settle(): Promise<void> {
  await Bun.sleep(0)
  await Bun.sleep(0)
}

describe("TUI host integration", () => {
  test("configures OpenTUI environment and emits OSC 7501/7577 terminal status and signed resume records", () => {
    const winEnv: Record<string, string | undefined> = {}
    configureOpenTuiEnvironment(winEnv, "win32")
    expect(winEnv.OPENTUI_FORCE_EXPLICIT_WIDTH).toBe("false")

    const overridden = { OPENTUI_FORCE_EXPLICIT_WIDTH: "true" }
    const nonWindows: Record<string, string | undefined> = {}
    configureOpenTuiEnvironment(overridden, "win32")
    configureOpenTuiEnvironment(nonWindows, "linux")
    expect(overridden.OPENTUI_FORCE_EXPLICIT_WIDTH).toBe("true")
    expect(nonWindows.OPENTUI_FORCE_EXPLICIT_WIDTH).toBeUndefined()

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

const desktopInstanceId = "b370a67d-1dbb-4b7c-9b22-c5f72ad8f5f0"
const desktopGatewayId = "a277eeea-a422-4691-aac5-2c7348a95140"
const desktopConnection = {
  protocolVersion: 1, gatewayId: desktopGatewayId,
  apiUrl: "http://127.0.0.1:8765", wsUrl: "ws://127.0.0.1:8765/ws",
  wsToken: "test-ws-secret", apiToken: "test-api-secret",
}
function desktopSource(value: unknown = desktopConnection, exitCode = 0) {
  const script = `const input = JSON.parse(await Bun.stdin.text());
    if (input.instanceId !== ${JSON.stringify(desktopInstanceId)} || input.gatewayId !== ${JSON.stringify(desktopGatewayId)}) process.exit(9);
    process.stdout.write(${JSON.stringify(JSON.stringify(value))}); process.exit(${exitCode});`
  return desktopConnectionSource({
    NANOBOT_TUI_DESKTOP_RESOLVER: JSON.stringify([process.execPath, "-e", script]),
    NANOBOT_TUI_DESKTOP_TARGET: JSON.stringify({ instanceId: desktopInstanceId, gatewayId: desktopGatewayId }),
  })!
}

describe("Desktop credential resolver", () => {
  test("ignores normal Python TUI, validates launcher metadata, refreshes via pipe, and accepts default ports", async () => {
    expect(desktopConnectionSource({})).toBeUndefined()
    expect(() => desktopConnectionSource({ NANOBOT_TUI_DESKTOP_TARGET: "{}" })).toThrow("Invalid Desktop")

    const resolver = desktopSource()
    const [first, second, defaultPort] = await Promise.all([
      resolver.resolve(),
      resolver.resolve(),
      desktopSource({
        ...desktopConnection,
        apiUrl: "http://127.0.0.1:80",
        wsUrl: "ws://127.0.0.1/ws",
      }).resolve(),
    ])
    for (const result of [first, second]) {
      const ws = new URL(result.wsUrl)
      expect(ws.searchParams.get("terminal_instance")).toBe(desktopGatewayId)
      expect(ws.searchParams.get("terminal_protocol")).toBe("1")
      expect(ws.searchParams.get("token")).toBe(desktopConnection.wsToken)
      expect(result.apiToken).toBe(desktopConnection.apiToken)
      expect(result.apiUrl).toBe(desktopConnection.apiUrl)
    }
    expect(defaultPort.apiUrl).toBe("http://127.0.0.1")
  }, 15_000)

  test("rejects untrusted connection fields and malformed, oversized, or failed helper output", async () => {
    const patches = [
      { protocolVersion: 2 }, { gatewayId: desktopInstanceId }, { apiToken: "" },
      { wsToken: "unsafe\nvalue" }, { wsUrl: "ws://external.example:8765/ws" },
      { apiUrl: "http://localhost:8765" }, { wsUrl: "ws://127.0.0.1:8766/ws" },
      { wsUrl: "ws://127.0.0.1:8765/ws?token=unexpected" },
      { apiUrl: "http://user:password@127.0.0.1:8765" },
      { apiUrl: "http://127.0.0.1:0" }, { apiUrl: "http://127.0.0.1:8765/api" },
    ]
    await Promise.all([
      ...patches.map((patch) =>
        expect(desktopSource({ ...desktopConnection, ...patch }).resolve()).rejects.toThrow("Selected Desktop is unavailable"),
      ),
      ...[desktopSource("test-secret"), desktopSource("x".repeat(9000)), desktopSource(desktopConnection, 3)].map((resolver) =>
        expect(resolver.resolve()).rejects.toThrow("Selected Desktop is unavailable"),
      ),
    ])
  }, 30_000)
})

function loopbackGet(path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: 1455 }, () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:1455\r\nConnection: close\r\n\r\n`)
    })
    let raw = ""
    socket.setEncoding("utf8")
    socket.on("data", (chunk) => { raw += chunk })
    socket.on("end", () => {
      const [head = "", body = ""] = raw.split("\r\n\r\n")
      const status = Number(head.split(" ")[1] ?? 0)
      resolve({ status, body })
    })
    socket.on("error", reject)
  })
}

describe("setup-callback", () => {
  test("detects loopback URLs safely", () => {
    expect(isLoopbackUrl("http://127.0.0.1:18790")).toBe(true)
    expect(isLoopbackUrl("http://localhost:8765")).toBe(true)
    expect(isLoopbackUrl("https://remote.example.com")).toBe(false)
    expect(isLoopbackUrl("not-a-url")).toBe(false)
  })

  test("rejects non-loopback or non-1455 redirect URIs", () => {
    expect(listenForSetupCallback(
      "https://auth.example/authorize?redirect_uri=https%3A%2F%2Fevil.example%2Fauth%2Fcallback&state=abc",
      () => {},
    )).toBeNull()
    expect(listenForSetupCallback(
      "https://auth.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A9999%2Fauth%2Fcallback&state=abc",
      () => {},
    )).toBeNull()
    expect(listenForSetupCallback(
      "https://auth.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback",
      () => {},
    )).toBeNull()
  })

  test("forwards one valid state-matched callback and stops cleanly", async () => {
    const received: string[] = []
    const authUrl = "https://auth.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=ok-state"
    const stop = listenForSetupCallback(authUrl, (url) => received.push(url))
    if (!stop) return
    try {
      const bad = await loopbackGet("/auth/callback?state=wrong&code=1")
      expect(bad.status).toBe(400)
      expect(received).toEqual([])

      const ok1 = await loopbackGet("/auth/callback?state=ok-state&code=xyz")
      expect(ok1.status).toBe(200)
      const ok2 = await loopbackGet("/auth/callback?state=ok-state&code=second")
      expect(ok2.status).toBe(200)
      expect(received).toHaveLength(1)
      expect(received[0]).toContain("code=xyz")
    } finally {
      stop()
    }
  })
})
