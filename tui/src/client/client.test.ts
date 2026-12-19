import { describe, expect, test } from "bun:test"

import {
  NanobotClient,
  applySidebarState,
  connectionEndpoint,
  fetchAvailableSkills,
  fetchGatewayConnection,
  fetchGatewayHealth,
  fetchHistory,
  fetchMentionCandidates,
  fetchRuntimeControls,
  fetchSessionCatalog,
  fetchSessionContext,
  fetchSlashCommands,
  type ConnectionStatus,
  type ConnectionStatusInfo,
  type InboundEvent,
} from "."
import { fetchSessions } from "./api"
import { GatewayConnectionError, sanitizeConnectionFailure } from "./connection"

class FakeSocket {
  static readonly OPEN = 1
  readonly sent: string[] = []
  readyState = FakeSocket.OPEN
  private readonly listeners = new Map<string, Array<(event: { data?: string }) => void>>()

  addEventListener(name: string, listener: (event: { data?: string }) => void): void {
    const listeners = this.listeners.get(name) || []
    listeners.push(listener)
    this.listeners.set(name, listeners)
  }

  close(): void {
    this.readyState = 3
  }

  send(value: string): void {
    this.sent.push(value)
  }

  emit(name: string, event: { data?: string } = {}): void {
    for (const listener of this.listeners.get(name) || []) listener(event)
  }
}

async function waitUntil(predicate: () => boolean, timeout = 1_000): Promise<void> {
  const deadline = Date.now() + timeout
  while (!predicate() && Date.now() < deadline) await Bun.sleep(2)
  if (!predicate()) throw new Error(`condition was not met within ${timeout}ms`)
}

describe("Desktop attach-only protocol", () => {
  const gatewayId = "4d7d6bea-6d4b-4da1-975f-3d835c986c50"
  async function fixture(run: (client: NanobotClient, socket: FakeSocket, statuses: ConnectionStatus[], attempts: () => number) => Promise<void>) {
    const original = globalThis.WebSocket
    let socket: FakeSocket | undefined
    let attempts = 0
    const statuses: ConnectionStatus[] = []
    Object.defineProperty(globalThis, "WebSocket", {
      configurable: true,
      value: class extends FakeSocket { constructor() { super(); socket = this } },
    })
    const client = new NanobotClient({
      expectedGatewayId: gatewayId, reconnect: false, reconnectDelayMs: 1,
      resolveConnection: async () => {
        attempts++
        return { wsUrl: "ws://127.0.0.1:8765/ws", apiUrl: "http://127.0.0.1:8765", apiToken: "fixture" }
      },
      onEvent: () => {}, onStatus: (status) => statuses.push(status),
    })
    try {
      client.connect()
      await waitUntil(() => !!socket)
      socket!.emit("open")
      await run(client, socket!, statuses, () => attempts)
    } finally {
      client.close()
      Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: original })
    }
  }
  test("rejects missing, changed, or incomplete handshake frames before any mutation", async () => {
    for (const terminal of [undefined, { protocolVersion: 2, gatewayId }, { protocolVersion: 1, gatewayId: "other" }]) {
      await fixture(async (client, socket, statuses, attempts) => {
        expect(() => client.newChat()).toThrow("Desktop identity not verified")
        await expect(client.updateRecovery("continue", "chat", "recovery")).rejects.toThrow("Desktop identity not verified")
        socket.emit("message", { data: JSON.stringify({ event: "ready", chat_id: "", client_id: "test", terminal }) })
        await Bun.sleep(20)
        expect(socket.sent).toHaveLength(0)
        expect(socket.readyState).toBe(3)
        expect(statuses.at(-1)).toBe("error")
        expect(attempts()).toBe(1)
      })
    }
    for (const fields of [{}, { chat_id: "" }, { chat_id: 1, client_id: "test" }, { chat_id: "", client_id: null }]) {
      await fixture(async (client, socket, statuses, attempts) => {
        socket.emit("message", { data: JSON.stringify({ event: "ready", terminal: { protocolVersion: 1, gatewayId }, ...fields }) })
        expect(() => client.newChat()).toThrow("Desktop identity not verified")
        await expect(client.updateRecovery("continue", "chat", "recovery")).rejects.toThrow("Desktop identity not verified")
        await Bun.sleep(20)
        expect(socket.sent).toHaveLength(0)
        expect(socket.readyState).toBe(3)
        expect(statuses.at(-1)).toBe("error")
        expect(attempts()).toBe(1)
      })
    }
  })
  test("connects once without replay/reconnect, validates edit receipts, and exits without lifecycle commands", async () => {
    await fixture(async (client, socket, statuses, attempts) => {
      socket.emit("message", { data: JSON.stringify({ event: "ready", chat_id: "", client_id: "test", terminal: { protocolVersion: 1, gatewayId } }) })
      expect(socket.sent.map((frame) => JSON.parse(frame).type)).toEqual(["new_chat"])
      socket.emit("message", { data: JSON.stringify({ event: "attached", chat_id: "desktop-chat" }) })
      client.send("one task")
      socket.emit("close")
      await Bun.sleep(20)
      expect(attempts()).toBe(1)
      expect(socket.sent.map((frame) => JSON.parse(frame).type)).toEqual(["new_chat", "message"])
      expect(() => client.send("another task")).toThrow()
      expect(statuses.at(-1)).toBe("error")
    })
    await fixture(async (client, socket) => {
      await expect(client.editMessage("user:old", "new text", "new-turn")).rejects.toThrow("chat is not ready")
      socket.emit("message", { data: JSON.stringify({ event: "ready", chat_id: "", client_id: "test", terminal: { protocolVersion: 1, gatewayId } }) })
      socket.emit("message", { data: JSON.stringify({ event: "attached", chat_id: "edit-chat" }) })
      const send = () => {
        const pending = client.editMessage("user:old", "new text", "new-turn")
        const frame = JSON.parse(socket.sent.at(-1)!)
        expect(frame).toEqual({ type: "webui_request", request_id: expect.any(String), action: "chat.edit",
          payload: { chat_id: "edit-chat", source_id: "user:old", text: "new text", turn_id: "new-turn" } })
        return { pending, reply: (fields: Record<string, unknown>) => socket.emit("message", {
          data: JSON.stringify({ event: "webui_response", request_id: frame.request_id, ...fields }),
        }) }
      }
      const success = send()
      success.reply({ ok: true, result: { accepted: true, turn_id: "new-turn" } })
      expect(await success.pending).toBeUndefined()
      for (const result of [null, { accepted: false, turn_id: "new-turn" }, { accepted: true }, { accepted: true, turn_id: "other" }]) {
        const invalid = send()
        invalid.reply({ ok: true, result })
        await expect(invalid.pending).rejects.toThrow("invalid edit receipt")
      }
      const failed = send()
      failed.reply({ ok: false, error: { status: 409, message: "edit_source_changed" } })
      await expect(failed.pending).rejects.toThrow("edit_source_changed")
    })
    await fixture(async (client, socket) => {
      client.close()
      expect(socket.sent).toHaveLength(0)
      expect(socket.readyState).toBe(3)
    })
  })
})

describe("gateway protocol", () => {
  test("bootstraps credentials, classifies health, rejects malformed bootstrap, and retries 401 once", async () => {
    // Bootstraps fresh websocket and API credentials
    {
      const original = globalThis.fetch
      let headers: Headers | undefined
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        headers = new Headers(init?.headers)
        return new Response(JSON.stringify({
          ws_url: "ws://nanobot.test/ws?mode=local",
          token: "socket token",
          api_token: "api-token",
        }))
      }) as typeof fetch

      try {
        const connection = await fetchGatewayConnection(
          "http://nanobot.test/webui/bootstrap",
          "bootstrap-secret",
          "http://nanobot.test",
          "tui-42",
        )
        expect(headers?.get("X-Nanobot-Auth")).toBe("bootstrap-secret")
        expect(connection).toEqual({
          wsUrl: "ws://nanobot.test/ws?mode=local&token=socket+token&client_id=tui-42",
          apiUrl: "http://nanobot.test",
          apiToken: "api-token",
        })
      } finally {
        globalThis.fetch = original
      }
    }

    // Classifies gateway health without sending credentials
    {
      const original = globalThis.fetch
      const requests: Array<{ url: string; headers: Headers }> = []
      const responses = [
        new Response(JSON.stringify({
          status: "degraded",
          process: "alive",
          ready: false,
          websocket: "unavailable",
        }), { status: 503 }),
        new Response(JSON.stringify({
          status: "ok",
          process: "alive",
          ready: true,
          websocket: "running",
        })),
        new Response("not json"),
      ]
      globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(input), headers: new Headers(init?.headers) })
        return Promise.resolve(responses.shift() || new Response("missing", { status: 500 }))
      }) as typeof fetch

      try {
        const healthUrl = "http://127.0.0.1:18790/health"
        expect(await fetchGatewayHealth(healthUrl)).toBe("degraded")
        expect(await fetchGatewayHealth(healthUrl)).toBe("ready")
        expect(await fetchGatewayHealth(healthUrl)).toBe("unreachable")
        expect(requests.map(({ url }) => url)).toEqual([healthUrl, healthUrl, healthUrl])
        expect(requests.every(({ headers }) => [...headers].length === 0)).toBe(true)
      } finally {
        globalThis.fetch = original
      }
    }

    // Rejects malformed bootstrap responses without retrying
    {
      const original = globalThis.fetch
      globalThis.fetch = (() => Promise.resolve(new Response("not json"))) as unknown as typeof fetch

      try {
        await expect(fetchGatewayConnection(
          "http://nanobot.test/webui/bootstrap",
          "bootstrap-secret",
          "http://nanobot.test",
          "tui-42",
        )).rejects.toMatchObject({
          message: "gateway bootstrap response is invalid",
          retryable: false,
        })
      } finally {
        globalThis.fetch = original
      }
    }

    // Retries an API request only once after reauthentication
    {
      const original = globalThis.fetch
      const authorizations: Array<string | null> = []
      let reauthenticationRequests = 0
      globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
        authorizations.push(new Headers(init?.headers).get("Authorization"))
        return Promise.resolve(new Response("Unauthorized", { status: 401 }))
      }) as typeof fetch

      try {
        await expect(fetchSlashCommands(
          "http://nanobot.test",
          "expired-api-token",
          async (rejectedApiToken) => {
            expect(rejectedApiToken).toBe("expired-api-token")
            reauthenticationRequests += 1
            return { apiUrl: "http://nanobot.test", apiToken: "fresh-api-token" }
          },
        )).rejects.toMatchObject({ message: "command request failed: HTTP 401" })
        expect(reauthenticationRequests).toBe(1)
        expect(authorizations).toEqual([
          "Bearer expired-api-token",
          "Bearer fresh-api-token",
        ])
      } finally {
        globalThis.fetch = original
      }
    }
  })

  test("waits for bootstrap, retries startup, escalates/recovers outages, sanitizes errors, and stops on permanent rejection", async () => {
    // Waits for bootstrap before opening websocket
    {
      const original = globalThis.WebSocket
      let resolveConnection: ((value: {
        wsUrl: string
        apiUrl: string
        apiToken: string
      }) => void) | undefined
      let requestedUrl = ""
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        value: class extends FakeSocket {
          constructor(url: string) {
            super()
            requestedUrl = url
          }
        },
      })

      try {
        const connections: string[] = []
        let healthChecks = 0
        const client = new NanobotClient({
          resolveConnection: () => new Promise((resolve) => { resolveConnection = resolve }),
          checkHealth: async () => {
            healthChecks += 1
            return "ready"
          },
          onConnection: (connection) => connections.push(connection.apiToken),
          onEvent: () => undefined,
          onStatus: () => undefined,
        })
        client.connect()
        await Bun.sleep(1)
        expect(requestedUrl).toBe("")
        resolveConnection?.({
          wsUrl: "ws://nanobot.test/ws?token=fresh",
          apiUrl: "http://nanobot.test",
          apiToken: "fresh-api-token",
        })
        await Bun.sleep(1)
        expect(requestedUrl).toBe("ws://nanobot.test/ws?token=fresh")
        expect(connections).toEqual(["fresh-api-token"])
        expect(healthChecks).toBe(0)
        client.close()
      } finally {
        Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: original })
      }
    }

    // Retries bootstrap while local gateway starts
    {
      const original = globalThis.WebSocket
      let attempts = 0
      let requestedUrl = ""
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        value: class extends FakeSocket {
          constructor(url: string) {
            super()
            requestedUrl = url
          }
        },
      })

      try {
        const client = new NanobotClient({
          resolveConnection: async () => {
            attempts += 1
            if (attempts === 1) throw new Error("gateway is still starting")
            return {
              wsUrl: "ws://nanobot.test/ws?token=second",
              apiUrl: "http://nanobot.test",
              apiToken: "second-api-token",
            }
          },
          reconnectDelayMs: 1,
          onEvent: () => undefined,
          onStatus: () => undefined,
        })
        client.connect()
        for (let index = 0; index < 20 && !requestedUrl; index += 1) await Bun.sleep(2)
        expect(attempts).toBe(2)
        expect(requestedUrl).toBe("ws://nanobot.test/ws?token=second")
        client.close()
      } finally {
        Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: original })
      }
    }

    // Escalates refused bootstrap with safe endpoint and retry diagnostics
    {
      const original = globalThis.fetch
      const bootstrapUrl = "http://bootstrap-user:bootstrap-pass@127.0.0.1:8769"
        + "/webui/bootstrap?token=socket-secret"
      const bootstrapSecret = "bootstrap-secret"
      const statuses: Array<{
        status: ConnectionStatus
        detail?: string
        info?: ConnectionStatusInfo
      }> = []
      const refused = new TypeError(
        `fetch failed for ${bootstrapUrl}&api_token=api-secret`,
        {
          cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8769"), {
            code: "ECONNREFUSED",
          }),
        },
      )
      globalThis.fetch = (() => Promise.reject(refused)) as unknown as typeof fetch
      const client = new NanobotClient({
        resolveConnection: () => fetchGatewayConnection(
          bootstrapUrl,
          bootstrapSecret,
          "http://127.0.0.1:8769",
          "tui-42",
        ),
        targetEndpoint: connectionEndpoint(bootstrapUrl),
        checkHealth: async () => "degraded",
        startupFailureDelayMs: 8,
        reconnectDelayMs: 100,
        onEvent: () => undefined,
        onStatus: (status, detail, info) => statuses.push({ status, detail, info }),
      })

      try {
        client.connect()
        await waitUntil(() => statuses.some(({ status }) => status === "unavailable"))
        const failure = [...statuses].reverse().find(({ status }) => status === "unavailable")

        expect(statuses[0]?.status).toBe("starting")
        expect(failure?.detail).toBe("connection refused")
        expect(failure?.info).toMatchObject({
          endpoint: "127.0.0.1:8769",
          attempt: 1,
          elapsedMs: expect.any(Number),
          health: "degraded",
        })
        const visible = JSON.stringify(statuses)
        expect(visible).not.toContain("bootstrap-user")
        expect(visible).not.toContain("bootstrap-pass")
        expect(visible).not.toContain(bootstrapSecret)
        expect(visible).not.toContain("socket-secret")
        expect(visible).not.toContain("api-secret")
        expect(visible).not.toContain("/webui/bootstrap")
      } finally {
        client.close()
        globalThis.fetch = original
      }
    }

    // Recovers after sustained bootstrap failures without hiding the outage
    {
      const original = globalThis.WebSocket
      const sockets: FakeSocket[] = []
      let available = false
      let attempts = 0
      const statuses: ConnectionStatus[] = []
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        value: class extends FakeSocket {
          constructor() {
            super()
            sockets.push(this)
          }
        },
      })
      const client = new NanobotClient({
        resolveConnection: async () => {
          attempts += 1
          if (!available) {
            throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })
          }
          return {
            wsUrl: "ws://127.0.0.1:8769/ws?token=fresh",
            apiUrl: "http://127.0.0.1:8769",
            apiToken: "fresh-api-token",
          }
        },
        targetEndpoint: "127.0.0.1:8769",
        checkHealth: async () => available ? "ready" : "degraded",
        startupFailureDelayMs: 8,
        reconnectDelayMs: 2,
        startupRetryMaxDelayMs: 2,
        onEvent: () => undefined,
        onStatus: (status) => statuses.push(status),
      })

      try {
        client.connect()
        await waitUntil(() => statuses.includes("unavailable"))
        available = true
        await waitUntil(() => sockets.length === 1)
        sockets[0]?.emit("open")
        await waitUntil(() => statuses.at(-1) === "connected")

        expect(attempts).toBeGreaterThan(1)
        expect(statuses.indexOf("starting")).toBeLessThan(statuses.indexOf("unavailable"))
        expect(statuses.indexOf("unavailable")).toBeLessThan(statuses.lastIndexOf("connected"))
      } finally {
        client.close()
        Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: original })
      }
    }

    // Sanitizes arbitrary connection errors and authenticated URLs
    {
      const authenticated = "wss://user:password@127.0.0.1:8769/ws"
        + "?token=socket-secret&api_token=api-secret"
      const unknown = new Error(`could not reach ${authenticated}`)
      const refused = Object.assign(new Error(`ECONNREFUSED ${authenticated}`), {
        code: "ECONNREFUSED",
      })

      expect(connectionEndpoint(authenticated)).toBe("127.0.0.1:8769")
      expect(sanitizeConnectionFailure(unknown)).toBe("connection failed")
      expect(sanitizeConnectionFailure(refused)).toBe("connection refused")
      expect(sanitizeConnectionFailure(unknown)).not.toContain("socket-secret")
    }

    // Reports permanent bootstrap rejection without retrying
    {
      let attempts = 0
      const statuses: string[] = []
      const client = new NanobotClient({
        resolveConnection: async () => {
          attempts += 1
          throw new GatewayConnectionError("gateway bootstrap failed: HTTP 401", false)
        },
        reconnectDelayMs: 1,
        onEvent: () => undefined,
        onStatus: (status, detail) => statuses.push(`${status}:${detail || ""}`),
      })
      client.connect()
      await Bun.sleep(5)
      expect(attempts).toBe(1)
      expect(statuses.at(-1)).toBe("error:gateway bootstrap failed: HTTP 401")
      client.close()
    }
  })

  test("exchanges lifecycle envelopes, launches workspace-scoped chats, reattaches on disconnect, and runs recovery mutations", async () => {
    // Delivers lifecycle frames with media metadata
    {
      const original = globalThis.WebSocket
      let socket: FakeSocket | undefined
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        value: class extends FakeSocket {
          constructor() {
            super()
            socket = this
          }
        },
      })
      const frames: InboundEvent[] = [
        { event: "ready", chat_id: "", client_id: "client" },
        { event: "attached", chat_id: "one" },
        { event: "history_invalidated", chat_id: "one" },
        {
          event: "user_message",
          chat_id: "one",
          text: "question",
          turn_id: "turn-one",
          active_turn_id: "turn-one",
          starts_turn: true,
          media_urls: [{ kind: "file", url: "/api/media/sig/file", name: "report.pdf" }],
        },
        { event: "message", chat_id: "one", text: "  __pycache__ `ticks`\n", render_as: "text" },
        { event: "message", chat_id: "one", text: "**Markdown reply**" },
        { event: "delta", chat_id: "one", text: "hello" },
        { event: "stream_end", chat_id: "one", resuming: false },
        { event: "turn_end", chat_id: "one", latency_ms: 12 },
      ]
      const delivered: InboundEvent[] = []
      const client = new NanobotClient({
        url: "ws://nanobot.test/ws",
        chatId: "one",
        onEvent: (event) => delivered.push(event),
        onStatus: () => undefined,
      })

      try {
        client.connect()
        if (!socket) throw new Error("socket was not created")
        socket.emit("open")
        for (const frame of frames) {
          socket.emit("message", { data: JSON.stringify(frame) })
        }
        expect(delivered).toEqual(frames.map((event) => event.event === "user_message"
          ? { ...event, editSourceId: "user:turn-one" } : event))
        socket.emit("message", { data: JSON.stringify({
          event: "message", chat_id: "one", text: "**Markdown reply**", render_as: true,
        }) })
        expect(delivered.at(-1)).toEqual({ event: "message", chat_id: "one", text: "**Markdown reply**" })
      } finally {
        client.close()
        Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: original })
      }
    }

    // Attaches and sends turns through the gateway envelope
    {
      const original = globalThis.WebSocket
      let socket: FakeSocket | undefined
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        value: class extends FakeSocket {
          constructor() {
            super()
            socket = this
          }
        },
      })

      try {
        const events: InboundEvent[] = []
        const client = new NanobotClient({
          url: "ws://nanobot.test/ws",
          chatId: "terminal",
          initialWorkspaceScope: {
            project_path: "/tmp/project",
            access_mode: "restricted",
          },
          onEvent: (event) => events.push(event),
          onStatus: () => undefined,
        })
        client.connect()
        if (!socket) throw new Error("socket was not created")
        socket.emit("message", {
          data: JSON.stringify({ event: "ready", chat_id: "", client_id: "client" }),
        })
        socket.emit("message", {
          data: JSON.stringify({
            event: "attached",
            chat_id: "terminal",
            model_preset: "Deep Research",
          }),
        })
        client.send("hello", {
          cliApps: [{ name: "github" }],
          sessionMentions: [{ name: "plan", session_key: "websocket:plan" }],
          userShell: true,
        })
        client.attach("other-chat")
        client.newChat()
        client.forkChat("terminal", 3, "Alternative")
        client.setWorkspaceScope({
          project_path: "/tmp/project",
          access_mode: "restricted",
        })

        const outbound = socket.sent.map((value) => JSON.parse(value) as Record<string, unknown>)
        expect(outbound[0]).toEqual({ type: "attach", chat_id: "terminal" })
        expect(outbound[1]?.type).toBe("message")
        expect(outbound[1]?.chat_id).toBe("terminal")
        expect(outbound[1]?.content).toBe("hello")
        expect(outbound[1]?.user_shell).toBe(true)
        expect(outbound[1]?.media).toBeUndefined()
        expect(outbound[1]?.cli_apps).toEqual([{ name: "github" }])
        expect(outbound[1]?.session_mentions).toEqual([
          { name: "plan", session_key: "websocket:plan" },
        ])
        expect(outbound[2]).toEqual({ type: "attach", chat_id: "other-chat" })
        expect(outbound[3]).toEqual({ type: "new_chat" })
        expect(outbound[4]).toEqual({
          type: "fork_chat",
          source_chat_id: "terminal",
          before_user_index: 3,
          title: "Alternative",
        })
        expect(outbound[5]).toEqual({
          type: "set_workspace_scope",
          chat_id: "terminal",
          workspace_scope: {
            project_path: "/tmp/project",
            access_mode: "restricted",
          },
        })
        expect(events.map((event) => event.event)).toEqual(["ready", "attached"])
        expect(events[1]).toEqual({
          event: "attached",
          chat_id: "terminal",
          model_preset: "Deep Research",
        })
      } finally {
        Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: original })
      }
    }

    // Starts fresh chat in launch workspace and preserves it across ready replay
    {
      const original = globalThis.WebSocket
      let socket: FakeSocket | undefined
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        value: class extends FakeSocket {
          constructor() {
            super()
            socket = this
          }
        },
      })

      try {
        const client = new NanobotClient({
          url: "ws://nanobot.test/ws",
          initialWorkspaceScope: {
            project_path: "/tmp/launch-project",
            access_mode: "restricted",
          },
          onEvent: () => undefined,
          onStatus: () => undefined,
        })
        client.connect()
        if (!socket) throw new Error("socket was not created")
        socket.emit("message", {
          data: JSON.stringify({ event: "ready", chat_id: "", client_id: "client" }),
        })
        socket.emit("message", {
          data: JSON.stringify({ event: "attached", chat_id: "draft-chat" }),
        })
        // A gateway restart re-sends ready while the TUI keeps the draft chat alive.
        socket.emit("message", {
          data: JSON.stringify({ event: "ready", chat_id: "", client_id: "client" }),
        })
        client.send("hello")

        expect(socket.sent.map((value) => JSON.parse(value))).toEqual([
          {
            type: "new_chat",
            workspace_scope: {
              project_path: "/tmp/launch-project",
              access_mode: "restricted",
            },
          },
          { type: "attach", chat_id: "draft-chat" },
          expect.objectContaining({
            type: "message",
            chat_id: "draft-chat",
            content: "hello",
            workspace_scope: {
              project_path: "/tmp/launch-project",
              access_mode: "restricted",
            },
          }),
        ])
      } finally {
        Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: original })
      }
    }

    // Reattaches the same generated chat after transient disconnect
    {
      const original = globalThis.WebSocket
      const sockets: FakeSocket[] = []
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        value: class extends FakeSocket {
          constructor() {
            super()
            sockets.push(this)
          }
        },
      })

      try {
        const statuses: Array<{
          status: ConnectionStatus
          detail?: string
          info?: ConnectionStatusInfo
        }> = []
        const client = new NanobotClient({
          url: "ws://nanobot.test/ws",
          reconnectDelayMs: 1,
          onEvent: () => undefined,
          onStatus: (status, detail, info) => statuses.push({ status, detail, info }),
        })
        client.connect()
        sockets[0]?.emit("open")
        sockets[0]?.emit("message", {
          data: JSON.stringify({ event: "ready", chat_id: "", client_id: "client" }),
        })
        sockets[0]?.emit("message", {
          data: JSON.stringify({ event: "attached", chat_id: "generated-chat" }),
        })
        sockets[0]?.emit("close")
        await Bun.sleep(5)

        expect(sockets).toHaveLength(2)
        const reconnecting = [...statuses].reverse().find(
          ({ status }) => status === "reconnecting",
        )
        expect(reconnecting).toMatchObject({
          status: "reconnecting",
          detail: "connection closed",
          info: { endpoint: "nanobot.test", attempt: 1 },
        })
        sockets[1]?.emit("open")
        sockets[1]?.emit("message", {
          data: JSON.stringify({ event: "ready", chat_id: "", client_id: "client-2" }),
        })
        const outbound = sockets[1]?.sent.map((value) => JSON.parse(value)) || []
        expect(outbound).toEqual([{ type: "attach", chat_id: "generated-chat" }])
        expect(statuses.at(-1)?.status).toBe("connected")
        client.close()
      } finally {
        Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: original })
      }
    }

    // Sends stale-safe recovery mutations and validates responses
    {
      const original = globalThis.WebSocket
      let socket: FakeSocket | undefined
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        value: class extends FakeSocket {
          constructor() {
            super()
            socket = this
          }
        },
      })

      try {
        const statuses: string[] = []
        const client = new NanobotClient({
          url: "ws://nanobot.test/ws",
          onEvent: () => undefined,
          onStatus: (status, detail) => statuses.push(`${status}:${detail || ""}`),
        })
        client.connect()
        if (!socket) throw new Error("socket was not created")

        const result = client.updateRecovery("continue", "chat", "recovery-1")
        const request = JSON.parse(socket.sent.at(-1) || "{}") as {
          request_id: string
          action: string
          payload: Record<string, string>
        }
        expect(request).toMatchObject({
          type: "webui_request",
          action: "recovery.continue",
          payload: { chat_id: "chat", recovery_id: "recovery-1" },
        })
        socket.emit("message", { data: JSON.stringify({
          event: "webui_response",
          request_id: request.request_id,
          ok: true,
          result: { status: "resuming", recovery_id: "recovery-1", attempts: 1 },
        }) })
        expect(await result).toEqual({
          status: "resuming",
          recovery_id: "recovery-1",
          attempts: 1,
        })
        expect(statuses).not.toContain("error:gateway sent an invalid event")

        const interrupted = client.updateRecovery("dismiss", "chat", "recovery-2")
        socket.emit("close")
        await expect(interrupted).rejects.toThrow("gateway connection closed")
        client.close()
      } finally {
        Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: original })
      }
    }
  })

  test("validates malformed gateway events, compaction phases, nested diffs, and retry/failure frames", () => {
    const withSocket = (run: (socket: FakeSocket, events: InboundEvent[], statuses: string[]) => void) => {
      const original = globalThis.WebSocket
      let socket: FakeSocket | undefined
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        value: class extends FakeSocket {
          constructor() {
            super()
            socket = this
          }
        },
      })
      const events: InboundEvent[] = []
      const statuses: string[] = []
      const client = new NanobotClient({
        url: "ws://nanobot.test/ws",
        onEvent: (event) => events.push(event),
        onStatus: (status, detail) => statuses.push(`${status}:${detail || ""}`),
      })
      try {
        client.connect()
        if (!socket) throw new Error("socket was not created")
        run(socket, events, statuses)
      } finally {
        client.close()
        Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: original })
      }
    }

    // Malformed general gateway events
    withSocket((socket, events, statuses) => {
      socket.emit("message", { data: "[]" })
      socket.emit("message", { data: JSON.stringify({ event: "delta", chat_id: "one" }) })
      socket.emit("message", {
        data: JSON.stringify({
          event: "user_message",
          chat_id: "one",
          text: "missing lifecycle",
        }),
      })
      socket.emit("message", {
        data: JSON.stringify({
          event: "message",
          chat_id: "one",
          text: "bad tool",
          tool_events: [{ call_id: 42 }],
        }),
      })
      socket.emit("message", {
        data: JSON.stringify({ event: "stream_end", chat_id: "one", resuming: "yes" }),
      })
      socket.emit("message", {
        data: JSON.stringify({ event: "session_updated", chat_id: "one", scope: 42 }),
      })
      socket.emit("message", {
        data: JSON.stringify({
          event: "user_message",
          chat_id: "one",
          text: "bad media",
          starts_turn: false,
          media_urls: [{ kind: "archive", url: "/api/media/sig/file" }],
        }),
      })
      socket.emit("message", {
        data: JSON.stringify({ event: "attached", chat_id: "one", model_preset: 42 }),
      })
      socket.emit("message", {
        data: JSON.stringify({ event: "turn_end", chat_id: "one", goal_state: [] }),
      })
      socket.emit("message", {
        data: JSON.stringify({ event: "session_updated", chat_id: "one", scope: "metadata" }),
      })
      socket.emit("message", {
        data: JSON.stringify({
          event: "turn_end",
          chat_id: "one",
          goal_state: { active: false, status: "blocked", ui_summary: "Approval required" },
        }),
      })
      socket.emit("message", { data: JSON.stringify({ event: "history_invalidated" }) })
      socket.emit("message", { data: JSON.stringify({ event: "future_gateway_event" }) })
      socket.emit("message", { data: JSON.stringify({ event: "error", detail: "global failure" }) })
      expect(statuses).toContain("error:gateway sent an invalid event")
      expect(statuses.filter((status) => status.includes("invalid event"))).toHaveLength(10)
      expect(events).toContainEqual({
        event: "session_updated",
        chat_id: "one",
        scope: "metadata",
      })
      expect(events).toContainEqual({ event: "error", detail: "global failure" })
      expect(events).toContainEqual({
        event: "turn_end",
        chat_id: "one",
        goal_state: { active: false, status: "blocked", ui_summary: "Approval required" },
      })
    })

    // Global session catalog and sidebar state push events
    withSocket((socket, events, statuses) => {
      socket.emit("message", { data: JSON.stringify({ event: "sessions_changed" }) })
      socket.emit("message", {
        data: JSON.stringify({
          event: "sidebar_state_updated",
          state: {
            schema_version: 1,
            pinned_keys: ["websocket:one"],
            title_overrides: { "websocket:one": "Pinned chat" },
            updated_at: "2026-08-13T10:00:00Z",
          },
        }),
      })
      for (const invalidState of [
        undefined,
        null,
        "bad",
        [],
        { pinned_keys: "not-an-array" },
        { pinned_keys: [42] },
        { title_overrides: [] },
        { title_overrides: { "websocket:one": 42 } },
        { updated_at: 42 },
      ]) {
        socket.emit("message", {
          data: JSON.stringify({
            event: "sidebar_state_updated",
            ...(invalidState === undefined ? {} : { state: invalidState }),
          }),
        })
      }
      expect(events).toEqual([
        { event: "sessions_changed" },
        {
          event: "sidebar_state_updated",
          state: {
            schema_version: 1,
            pinned_keys: ["websocket:one"],
            title_overrides: { "websocket:one": "Pinned chat" },
            updated_at: "2026-08-13T10:00:00Z",
          },
        },
      ])
      expect(statuses.filter((status) => status.includes("invalid event"))).toHaveLength(9)
    })

    // Compaction phases and malformed compaction frames
    withSocket((socket, events, statuses) => {
      const base = { event: "context_compaction", chat_id: "chat", compaction_id: "compact-1" }
      for (const phase of ["started", "succeeded", "failed", "cancelled"]) {
        socket.emit("message", { data: JSON.stringify({ ...base, phase }) })
      }
      for (const invalid of [
        { phase: "unknown" },
        { phase: "started", compaction_id: "" },
        { phase: "started", compaction_id: 42 },
        { phase: "started", compaction_id: undefined },
        { phase: "started", chat_id: undefined },
      ]) {
        socket.emit("message", { data: JSON.stringify({ ...base, ...invalid }) })
      }
      expect(events.map((event) => event.event)).toEqual(Array(4).fill("context_compaction"))
      expect(events.map((event) => "phase" in event ? event.phase : null)).toEqual([
        "started", "succeeded", "failed", "cancelled",
      ])
      expect(statuses.filter((status) => status.includes("invalid event"))).toHaveLength(5)
    })

    // Nested unified diff payloads
    withSocket((socket, events, statuses) => {
      socket.emit("message", { data: JSON.stringify({
        event: "file_edit",
        chat_id: "chat",
        edits: [{
          call_id: "edit-1",
          tool: "edit_file",
          path: "src/app.ts",
          status: "done",
          added: 1,
          deleted: 1,
          diff: { format: "unified", truncated: false, text: "--- a\n+++ b" },
        }],
      }) })
      socket.emit("message", { data: JSON.stringify({
        event: "file_edit",
        chat_id: "chat",
        edits: [{ diff: { format: "unified", text: ["not", "a", "string"] } }],
      }) })

      expect(events).toHaveLength(1)
      expect(events[0]?.event).toBe("file_edit")
      expect(statuses).toContain("error:gateway sent an invalid event")
    })

    // Structured retry and failed turn events
    withSocket((socket, events, statuses) => {
      socket.emit("message", { data: JSON.stringify({
        event: "retry_status",
        chat_id: "chat",
        turn_id: "turn-1",
        state: "waiting",
        attempt: 2,
        max_attempts: 4,
        error_kind: "connection",
        retry_after_s: 3.5,
      }) })
      socket.emit("message", { data: JSON.stringify({
        event: "retry_status",
        chat_id: "chat",
        turn_id: "turn-1",
        state: "cleared",
        attempt: 4,
        max_attempts: 4,
        error_kind: "connection",
      }) })
      socket.emit("message", { data: JSON.stringify({
        event: "turn_end",
        chat_id: "chat",
        turn_id: "turn-1",
        outcome: "failed",
        failure_kind: "model",
        failure_error_kind: "connection",
        failure_attempts: 4,
        failure_message: "Model provider request failed.",
      }) })
      socket.emit("message", { data: JSON.stringify({
        event: "retry_status",
        chat_id: "chat",
        state: "waiting",
        attempt: 0,
        error_kind: "connection",
      }) })
      socket.emit("message", { data: JSON.stringify({
        event: "turn_end",
        chat_id: "chat",
        outcome: "failed",
        failure_kind: "model",
        failure_attempts: 0,
      }) })

      const notice = { event: "turn_failure_notice", chat_id: "chat", failure_kind: "tool" } as const
      for (const frame of [notice, { ...notice, failure_kind: "other" }, { ...notice, failure_error_kind: 1 }]) {
        socket.emit("message", { data: JSON.stringify(frame) })
      }
      expect(events).toHaveLength(4)
      expect(events[3]).toEqual(notice)
      expect(events[0]?.event).toBe("retry_status")
      expect(events[1]?.event).toBe("retry_status")
      expect(events[2]?.event).toBe("turn_end")
      expect(statuses).toContain("error:gateway sent an invalid event")
    })
  })

  test("loads runtime controls, history pagination/compaction, session context, slash commands, and available skills", async () => {
    const withFetch = async (handler: typeof fetch, run: () => Promise<void>) => {
      const original = globalThis.fetch
      globalThis.fetch = handler
      try {
        await run()
      } finally {
        globalThis.fetch = original
      }
    }

    // Runtime model and access controls (both available and workspace controls 404)
    await withFetch((async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith("/api/settings")) return new Response(JSON.stringify({
        model_presets: [
          { name: "Codex", model: "openai-codex/gpt-5.6" },
          { name: "broken" },
        ],
      }))
      return new Response(JSON.stringify({ controls: { can_use_full_access: true } }))
    }) as typeof fetch, async () => {
      expect(await fetchRuntimeControls("http://nanobot.test", "secret")).toEqual({
        modelPresets: [{ name: "Codex", model: "openai-codex/gpt-5.6" }],
        canUseFullAccess: true,
      })
    })

    await withFetch(((input: string | URL | Request) => Promise.resolve(
      String(input).endsWith("/api/settings")
        ? new Response(JSON.stringify({
          model_presets: [{ name: "fast", model: "openai/gpt-5.6" }],
        }))
        : new Response("", { status: 404 }),
    )) as typeof fetch, async () => {
      expect(await fetchRuntimeControls("http://nanobot.test", "secret")).toEqual({
        modelPresets: [{ name: "fast", model: "openai/gpt-5.6" }],
        canUseFullAccess: false,
      })
    })

    // Canonical history pagination
    {
      let requested = ""
      await withFetch(((input: string | URL | Request) => {
        requested = String(input)
        return Promise.resolve(Response.json({
          schemaVersion: 3, projection: "events",
          events: [
            { event: "user_message", chat_id: "chat", starts_turn: true, text: "hello", turn_id: "turn-1" },
            { event: "stream_end", chat_id: "chat", text: "hi" },
          ],
          page: { has_more_before: true, before_cursor: "older-1" },
        }))
      }) as typeof fetch, async () => {
        expect(await fetchHistory("http://nanobot.test", "token", "chat", "newer-page")).toEqual({
          messages: [
            { role: "user", content: "hello", turnId: "turn-1", editSourceId: "user:turn-1" },
            { role: "assistant", content: "hi", forkIndex: 1 },
          ],
          hasMoreBefore: true, beforeCursor: "older-1",
        })
        expect(requested).toContain("before=newer-page")
      })
    }

    // Compaction history as activity rows
    await withFetch(Object.assign(async () => Response.json({
      schemaVersion: 3, projection: "events",
      events: ["started", "succeeded", "failed", "cancelled"].map((phase) => ({
        event: "context_compaction", chat_id: "chat", compaction_id: phase, phase,
      })),
    }), { preconnect: globalThis.fetch.preconnect }), async () => {
      const history = await fetchHistory("http://nanobot.test", "token", "chat")
      expect(history.messages).toEqual(
        (["started", "succeeded", "failed", "cancelled"] as const).map((phase) => ({
          role: "activity", content: "", compaction: { id: phase, phase },
        })),
      )
    })

    // Explainable session context projection
    await withFetch((() => Promise.resolve(new Response(JSON.stringify({
      total_messages: 24,
      archived_messages: 16,
      replay_messages: 10,
      estimated_replay_tokens: 2048,
      estimated_summary_tokens: 128,
      estimated_session_tokens: 2176,
      archived_summary: "Older work was compacted.",
      archived_summary_at: "2026-08-13T10:00:00Z",
      last_usage: {
        prompt_tokens: 1200,
        completion_tokens: 80,
        total_tokens: 1280,
        context_tokens: 1200,
        cached_tokens: 900,
        request_count: 1,
        estimated_tokens: 0,
        generation_ms: 4000,
        measured_completion_tokens: 80,
        ttft_ms: 250,
        timed_requests: 1,
      },
    })))) as unknown as typeof fetch, async () => {
      expect(await fetchSessionContext("http://nanobot.test", "secret", "chat")).toEqual({
        archivedMessages: 16,
        replayMessages: 10,
        estimatedSessionTokens: 2176,
        archivedSummary: "Older work was compacted.",
        lastUsage: {
          prompt_tokens: 1200,
          completion_tokens: 80,
          total_tokens: 1280,
          context_tokens: 1200,
          cached_tokens: 900,
          request_count: 1,
          estimated_tokens: 0,
          generation_ms: 4000,
          measured_completion_tokens: 80,
          ttft_ms: 250,
          timed_requests: 1,
        },
      })
    })

    // Slash command catalog and dropping unknown lifecycle metadata
    {
      let authorization = ""
      await withFetch(((_: string | URL | Request, init?: RequestInit) => {
        authorization = new Headers(init?.headers).get("Authorization") || ""
        return Promise.resolve(new Response(JSON.stringify({
          commands: [
            {
              command: "/inspect",
              title: "History",
              description: "Inspect a session",
              arg_hint: "[n]",
              accepts_args: true,
              lifecycle: "side_channel",
            },
            { title: "invalid" },
          ],
        })))
      }) as typeof fetch, async () => {
        expect(await fetchSlashCommands("http://nanobot.test", "secret")).toEqual([{
          command: "/inspect",
          title: "History",
          description: "Inspect a session",
          argHint: "[n]",
          lifecycle: "side_channel",
          acceptsArgs: true,
        }])
        expect(authorization).toBe("Bearer secret")
      })

      await withFetch((() => Promise.resolve(new Response(JSON.stringify({
        commands: [{
          command: "/future",
          title: "Future",
          description: "Unknown lifecycle",
          lifecycle: "future_mode",
        }],
      })))) as unknown as typeof fetch, async () => {
        expect(await fetchSlashCommands("http://nanobot.test", "secret")).toEqual([])
      })
    }

    // Only enabled and available skills
    {
      let authorization = ""
      await withFetch(((_: string | URL | Request, init?: RequestInit) => {
        authorization = new Headers(init?.headers).get("Authorization") || ""
        return Promise.resolve(new Response(JSON.stringify({
          skills: [
            {
              name: "verify",
              description: "Verify public behavior",
              source: "builtin",
              enabled: true,
              available: true,
            },
            {
              name: "disabled",
              description: "Disabled skill",
              source: "workspace",
              enabled: false,
              available: true,
            },
            {
              name: "unavailable",
              description: "Missing dependency",
              source: "builtin",
              enabled: true,
              available: false,
            },
            { name: "my skill", enabled: true, available: true },
            { name: "技能", enabled: true, available: true },
            { enabled: true, available: true },
          ],
        })))
      }) as typeof fetch, async () => {
        expect(await fetchAvailableSkills("http://nanobot.test", "secret")).toEqual([{
          name: "verify",
          description: "Verify public behavior",
        }])
        expect(authorization).toBe("Bearer secret")
      })
    }
  })

  test("loads WebUI sessions and mention namespaces while reserving canonical handles and rejecting malformed identities", async () => {
    const withFetch = async (handler: typeof fetch, run: () => Promise<void>) => {
      const original = globalThis.fetch
      globalThis.fetch = handler
      try {
        await run()
      } finally {
        globalThis.fetch = original
      }
    }

    // Loads and normalizes WebUI sessions
    await withFetch(((input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith("/api/webui/sidebar-state")) {
        return Promise.resolve(new Response(JSON.stringify({
          pinned_keys: ["websocket:chat-1"],
          title_overrides: { "websocket:chat-1": "Pinned release" },
        })))
      }
      return Promise.resolve(new Response(JSON.stringify({
        sessions: [
          {
            key: "websocket:chat-1",
            handle: { id: "handle_plan", name: "luma" },
            archived: true,
            title: "Release plan",
            preview: "Prepare the release",
            created_at: "2026-08-12T10:00:00Z",
            updated_at: "2026-08-13T10:00:00Z",
            run_started_at: 123,
            model_preset: "Deep Research",
          },
          { key: "cli:direct", title: "Not a WebUI session" },
          { key: 42 },
        ],
      })))
    }) as typeof fetch, async () => {
      expect(await fetchSessions("http://nanobot.test", "secret")).toEqual([{
        key: "websocket:chat-1",
        handle: { id: "handle_plan", name: "luma" },
        chatId: "chat-1",
        title: "Pinned release",
        preview: "Prepare the release",
        updatedAt: "2026-08-13T10:00:00Z",
        runStartedAt: 123,
        modelPreset: "Deep Research",
        pinned: true,
        archived: true,
      }])
    })

    // Combines installed tools and saved sessions in one mention namespace
    await withFetch(((input: string | URL | Request) => {
      const url = String(input)
      if (url.includes("cli-apps")) {
        return Promise.resolve(new Response(JSON.stringify({
          apps: [{ name: "github", display_name: "GitHub", description: "Repository tools", installed: true }],
        })))
      }
      if (url.includes("mcp-presets")) {
        return Promise.resolve(new Response(JSON.stringify({
          presets: [{
            name: "linear",
            display_name: "Linear",
            description: "Issue tracker",
            installed: true,
            configured: true,
          }],
        })))
      }
      if (url.includes("sidebar-state")) return Promise.resolve(new Response("{}"))
      return Promise.resolve(new Response(JSON.stringify({
        sessions: [{
          key: "websocket:plan",
          handle: { id: "handle_plan", name: "luma" },
          title: "Release plan",
          preview: "Ship it",
        }],
      })))
    }) as typeof fetch, async () => {
      expect(await fetchMentionCandidates("http://nanobot.test", "secret")).toEqual([
        {
          kind: "cli",
          name: "github",
          displayName: "GitHub",
          description: "Repository tools",
        },
        {
          kind: "mcp",
          name: "linear",
          displayName: "Linear",
          description: "Issue tracker",
        },
        {
          kind: "session",
          name: "luma",
          displayName: "Release plan",
          description: "Ship it",
          session: {
            id: "handle_plan",
            name: "luma",
            session_key: "websocket:plan",
            title: "Release plan",
          },
        },
      ])
    })

    // Reserves canonical session names across tools, renames, and list reordering
    {
      let renamed = false
      const sessions = [
        { key: "websocket:plan", handle: { id: "handle_plan", name: "luma" }, title: "Same title" },
        { key: "websocket:notes", handle: { id: "handle_notes", name: "bime" }, title: "Same title" },
      ]
      await withFetch(((input: string | URL | Request) => {
        const url = String(input)
        if (url.includes("cli-apps")) return Promise.resolve(Response.json({
          apps: [{ name: "luma", installed: true }],
        }))
        if (url.includes("mcp-presets")) return Promise.resolve(Response.json({
          presets: [{ name: "LUMA", installed: true, configured: true }],
        }))
        if (url.includes("sidebar-state")) return Promise.resolve(Response.json({
          title_overrides: renamed ? { "websocket:plan": "Renamed chat" } : {},
        }))
        return Promise.resolve(Response.json({ sessions: renamed ? [...sessions].reverse() : sessions }))
      }) as typeof fetch, async () => {
        const before = await fetchMentionCandidates("http://nanobot.test", "secret")
        expect(before.map(({ kind, name, targetName }) => ({ kind, name, targetName }))).toEqual([
          { kind: "cli", name: "luma-2", targetName: "luma" },
          { kind: "mcp", name: "LUMA-3", targetName: "LUMA" },
          { kind: "session", name: "luma", targetName: undefined },
          { kind: "session", name: "bime", targetName: undefined },
        ])
        expect(before.filter((item) => item.kind === "session").map((item) => item.displayName))
          .toEqual(["Same title", "Same title"])

        renamed = true
        const after = await fetchMentionCandidates("http://nanobot.test", "secret")
        expect(after.filter((item) => item.kind === "session").map((item) => item.session)).toEqual([
          { id: "handle_notes", name: "bime", session_key: "websocket:notes", title: "Same title" },
          { id: "handle_plan", name: "luma", session_key: "websocket:plan", title: "Renamed chat" },
        ])
        expect(after.find((item) => item.name === "luma")?.displayName).toBe("Renamed chat")
        expect(after.slice(0, 2)).toEqual(before.slice(0, 2))
      })
    }

    // Keeps sessions navigable without inventing handles for missing or malformed API identities
    await withFetch(((input: string | URL | Request) => Promise.resolve(Response.json(
      String(input).endsWith("/api/sessions") ? {
        sessions: [
          { key: "websocket:missing", title: "Missing handle" },
          { key: "websocket:invalid", handle: { id: 42, name: "luma" }, title: "Invalid handle" },
          { key: "websocket:alias", handle: { id: "handle_alias", name: "Release-plan" }, title: "Old alias" },
        ],
      } : {},
    ))) as typeof fetch, async () => {
      const sessions = await fetchSessions("http://nanobot.test", "secret")
      expect(sessions.map((session) => [session.key, session.title, session.handle])).toEqual([
        ["websocket:missing", "Missing handle", undefined],
        ["websocket:invalid", "Invalid handle", undefined],
        ["websocket:alias", "Old alias", undefined],
      ])
      expect(await fetchMentionCandidates("http://nanobot.test", "secret")).toEqual([])
    })

    // Reuses live sidebar state in fetchSessionCatalog and restores base titles via applySidebarState
    {
      const calls: string[] = []
      await withFetch(((input: string | URL | Request) => {
        const url = String(input)
        calls.push(url)
        if (url.endsWith("/api/webui/sidebar-state")) {
          return Promise.resolve(Response.json({
            pinned_keys: ["websocket:one"],
            title_overrides: { "websocket:one": "Overridden title" },
          }))
        }
        return Promise.resolve(Response.json({
          sessions: [
            { key: "websocket:one", title: "Original title", preview: "First" },
            { key: "websocket:two", title: "Second title", preview: "Second" },
          ],
        }))
      }) as typeof fetch, async () => {
        const initial = await fetchSessionCatalog("http://nanobot.test", "secret")
        expect(calls).toEqual([
          "http://nanobot.test/api/sessions",
          "http://nanobot.test/api/webui/sidebar-state",
        ])
        expect(initial.sessions.map((s) => [s.key, s.title, s.pinned])).toEqual([
          ["websocket:one", "Overridden title", true],
          ["websocket:two", "Second title", false],
        ])

        calls.length = 0
        const refreshed = await fetchSessionCatalog(
          "http://nanobot.test",
          "secret",
          undefined,
          initial.sidebarState ?? undefined,
        )
        expect(calls).toEqual(["http://nanobot.test/api/sessions"])
        expect(refreshed.sessions.map((s) => [s.key, s.title, s.pinned])).toEqual([
          ["websocket:one", "Overridden title", true],
          ["websocket:two", "Second title", false],
        ])

        const cleared = applySidebarState(refreshed.sessions, refreshed.baseTitles, {
          pinned_keys: ["websocket:two"],
          title_overrides: {},
        })
        expect(cleared.map((s) => [s.key, s.title, s.pinned])).toEqual([
          ["websocket:one", "Original title", false],
          ["websocket:two", "Second title", true],
        ])
      })
    }
  })
})


test("uploads clipboard bytes over HTTP, sends only a reference, and awaits acceptance", async () => {
  const originalSocket = globalThis.WebSocket
  const originalFetch = globalThis.fetch
  let socket: FakeSocket | undefined
  const raw = "x".repeat(1_089_490)
  Object.defineProperty(globalThis, "WebSocket", { configurable: true,
    value: class extends FakeSocket { constructor() { super(); socket = this } } })
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe("http://127.0.0.1:1234/api/attachments")
    expect(init?.method).toBe("POST")
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer capability")
    expect(await (init?.body as Blob).text()).toBe(raw)
    return Response.json({ reference: "binary-ref" }, { status: 201 })
  }) as typeof fetch
  const client = new NanobotClient({ url: "ws://127.0.0.1:1234/ws?token=one-shot", chatId: "chat",
    reconnect: false, onStatus() {}, onEvent() {} })
  try {
    client.connect()
    if (!socket) throw new Error("no socket")
    socket.emit("message", { data: JSON.stringify({ event: "ready", chat_id: "chat", client_id: "test",
      upload: { path: "/api/attachments", token: "capability" } }) })
    let accepted = false
    const delivery = client.sendAttachments("look", { media: [
      { data_url: `data:image/png;base64,${btoa(raw)}`, name: "clipboard.png" },
    ] }).then(() => { accepted = true })
    await waitUntil(() => socket!.sent.some((frame) => frame.includes("binary-ref")))
    expect(accepted).toBe(false)
    const frame = socket.sent.find((value) => value.includes("binary-ref"))!
    expect(frame.length).toBeLessThan(1024)
    expect(frame).not.toContain("data_url")
    const payload = JSON.parse(frame)
    socket.emit("message", { data: JSON.stringify({ event: "message_accepted", chat_id: "chat", turn_id: payload.turn_id }) })
    await delivery
    expect(accepted).toBe(true)
  } finally {
    client.close()
    globalThis.fetch = originalFetch
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: originalSocket })
  }
})

test("NanobotClient.requestMutation correlates tui-* requests, formats HTTP errors, and isolates chat events", async () => {
  const originalSocket = globalThis.WebSocket
  let socket: FakeSocket | undefined
  const inbound: InboundEvent[] = []
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    value: class extends FakeSocket { constructor() { super(); socket = this } },
  })
  const client = new NanobotClient({
    url: "ws://127.0.0.1:1234/ws?token=one-shot",
    chatId: "chat",
    reconnect: false,
    onStatus() {},
    onEvent(event) { inbound.push(event) },
  })
  try {
    client.connect()
    if (!socket) throw new Error("no socket")
    socket.emit("message", { data: JSON.stringify({ event: "ready", chat_id: "chat", client_id: "test" }) })

    const mutations = () => socket!.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === "webui_request")

    const okPromise = client.requestMutation<{ status: string }>("settings.model.probe", { preset_name: "sonnet" })
    await waitUntil(() => mutations().length === 1)
    const sentOk = mutations()[0]!
    expect(sentOk.type).toBe("webui_request")
    expect(sentOk.action).toBe("settings.model.probe")
    expect(sentOk.payload).toEqual({ preset_name: "sonnet" })
    expect(String(sentOk.request_id)).toMatch(/^tui-/)

    socket.emit("message", {
      data: JSON.stringify({
        event: "webui_response",
        request_id: sentOk.request_id,
        ok: true,
        result: { status: "ok" },
      }),
    })
    expect(await okPromise).toEqual({ status: "ok" })

    const errPromise = client.requestMutation("settings.provider.oauth_complete", { provider: "openai_codex" })
    await waitUntil(() => mutations().length === 2)
    const sentErr = mutations()[1]!
    socket.emit("message", {
      data: JSON.stringify({
        event: "webui_response",
        request_id: sentErr.request_id,
        ok: false,
        error: { status: 400, message: "Invalid callback URL" },
      }),
    })
    await expect(errPromise).rejects.toThrow("HTTP 400: Invalid callback URL")
    // webui_response frames must never leak to chat inbound events.
    expect(inbound.some((e) => (e as { event?: string }).event === "webui_response")).toBe(false)
  } finally {
    client.close()
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: originalSocket })
  }
})
