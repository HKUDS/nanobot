import { describe, expect, test } from "bun:test"
import net from "node:net"

import { isLoopbackUrl, listenForSetupCallback } from "./setup-callback"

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
    if (!stop) return // Port 1455 already busy in host environment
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
