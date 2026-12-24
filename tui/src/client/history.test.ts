import { afterEach, describe, expect, mock, test } from "bun:test"
import { fetchHistory, fetchSessionUsage } from "."

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

function respond(events: Array<Record<string, unknown>>, page = {}) {
  globalThis.fetch = Object.assign(async () => Response.json({
    schemaVersion: 3, projection: "events",
    events: events.map((event) => ({ chat_id: "chat", turn_id: "turn", ...event })),
    page,
  }), { preconnect: originalFetch.preconnect })
}

test("restores canonical history, edit targets, literal shell output, and resumed streams", async () => {
  const media = [{ kind: "image" as const, url: "/api/media/image", name: "shot.png" }]
  const tools = [{ phase: "end", call_id: "read", name: "read_file" }]
  const edits = [{ tool: "edit_file", path: "a.py", added: 1 }]
  respond([
    { event: "user_message", starts_turn: true, text: "question", media_urls: media, projection_id: "user" },
    { event: "user_message", starts_turn: true, text: "question", media_urls: media, projection_id: "user" },
    { event: "reasoning_delta", text: "private reasoning" },
    { event: "reasoning_end", text: "private reasoning" },
    { event: "message", kind: "reasoning", text: "private reasoning" },
    { event: "message", kind: "tool_hint", text: "", tool_events: tools },
    { event: "file_edit", edits },
    { event: "delta", text: "partial" },
    { event: "stream_end", text: "answer" },
    { event: "message", text: "answer" },
    { event: "turn_end" },
  ], { has_more_before: true, before_cursor: "older", user_message_offset: 7 })
  expect(await fetchHistory("http://fixture", "token", "chat")).toEqual({
    messages: [
      { role: "user", content: "question", media, turnId: "turn", editSourceId: "user:turn" },
      { role: "activity", content: "", toolEvents: tools },
      { role: "activity", content: "", fileEdits: edits },
      { role: "assistant", content: "answer", forkIndex: 8 },
    ],
    hasMoreBefore: true, beforeCursor: "older",
  })

  const user = { event: "user_message", starts_turn: true, text: "same caption" }
  respond([
    { ...user, turn_id: "first", input_id: "user:input", projection_id: "first-row" },
    { ...user, turn_id: "second", projection_id: "second-row" },
    { ...user, turn_id: undefined, projection_id: "legacy-row" },
    { ...user, text: "", media_urls: [{ kind: "file", url: "/api/media/file" }], turn_id: "file" },
    { ...user, turn_id: undefined },
    { ...user, input_id: "session-message:external-input" },
    { ...user, provenance: { session_message: { message_id: "notice", session: { id: "handle_chat", name: "luma" } } } },
    { ...user, cli_apps: [{ name: "drawio" }] },
    { ...user, mcp_presets: [{ name: "dev" }] },
    { ...user, session_mentions: [{ name: "luma", session_key: "websocket:chat" }] },
    { ...user, text: "  !ls" }, { ...user, text: "/stop" },
    { ...user, text: "ask @luma" }, { ...user, text: "> [!QUOTE]\n> context\n\nrespond" },
  ])
  const { messages } = await fetchHistory("http://fixture", "token", "chat")
  expect(messages).toHaveLength(14)
  expect(messages.flatMap((row) => row.editSourceId ? [row.editSourceId] : []))
    .toEqual(["user:input", "user:second", "legacy-row", "user:file"])

  const output = "  __pycache__ `ticks`\n![image](image.png) <b>HTML</b>\n```mermaid\ngraph TD; A --> B\n```\n"
  respond([
    { event: "user_message", starts_turn: false, text: "!ls", turn_id: "shell" },
    { event: "message", text: output, render_as: "text", turn_id: "shell" },
    { event: "user_message", starts_turn: true, text: "explain", turn_id: "answer" },
    { event: "message", text: "**Markdown** \\(x_1^2\\)", turn_id: "answer" },
    { event: "turn_end", turn_id: "answer" },
    { event: "message", text: "**Another reply**", render_as: true, turn_id: "next" },
  ])
  expect((await fetchHistory("http://fixture", "token", "chat")).messages).toEqual([
    { role: "user", content: "!ls", turnId: "shell" },
    { role: "assistant", content: output, renderAs: "text", forkIndex: 1 },
    { role: "user", content: "explain", turnId: "answer", editSourceId: "user:answer" },
    { role: "assistant", content: "**Markdown** \\(x_1^2\\)", forkIndex: 2 },
    { role: "assistant", content: "**Another reply**", forkIndex: 2 },
  ])

  respond([
    { event: "user_message", starts_turn: true, text: "question" },
    { event: "delta", text: "first" },
    { event: "stream_end", text: "first" },
    { event: "message", kind: "progress", text: "tool summary", trace_detail: { ref: "trace" } },
    { event: "stream_end", text: "second", resuming: true, merge_next: true },
    { event: "delta", text: " continued" },
    { event: "stream_end" },
    { event: "turn_end" },
    { event: "user_message", starts_turn: true, text: "next", turn_id: "next" },
    { event: "delta", text: "unfinished", turn_id: "next" },
  ])
  const history = await fetchHistory("http://fixture", "token", "chat")
  expect(history.messages.map((row) => row.content)).toEqual([
    "question", "first", "tool summary", "second continued", "next", "unfinished",
  ])
})

test("recovers usage across compaction boundaries and rejects malformed responses or events", async () => {
  const rounds = Array.from({ length: 10 }, (_, i) => ({ prompt_tokens: (i + 1) * 10 }))
  const completed = {
    event: "turn_end", usage: { context_tokens: 100 },
    context_window_tokens: 1000, round_usages: rounds,
  }
  respond([{ event: "stream_end", text: "answer" }, completed])
  expect(await fetchSessionUsage("http://fixture", "token", "chat")).toEqual({
    context: { tokens: 100, windowTokens: 1000 }, rounds: rounds.slice(-8),
  })
  const compacted = { event: "context_compaction", compaction_id: "compact", phase: "succeeded" }
  respond([completed, compacted, { event: "delta", text: "still running", turn_id: "next" }])
  expect(await fetchSessionUsage("http://fixture", "token", "chat")).toEqual({
    context: null, rounds: rounds.slice(-8),
  })
  expect((await fetchHistory("http://fixture", "token", "chat")).messages[0]).toEqual({
    role: "activity", content: "", compaction: { id: "compact", phase: "succeeded" },
  })
  respond([completed, compacted, { ...completed, turn_id: "next", usage: { context_tokens: 20 }, round_usages: [] }])
  expect((await fetchSessionUsage("http://fixture", "token", "chat")).context)
    .toEqual({ tokens: 20, windowTokens: 1000 })

  for (const payload of [
    {}, { schemaVersion: 3, messages: [] },
    { schemaVersion: 3, projection: "events", events: null },
    { schemaVersion: 3, projection: "future", messages: [] },
  ]) {
    globalThis.fetch = Object.assign(async () => Response.json(payload), { preconnect: originalFetch.preconnect })
    await expect(fetchHistory("http://fixture", "token", "chat")).rejects.toThrow("history response")
  }
  for (const event of [
    { event: "user_message", text: 42 },
    { event: "user_message", starts_turn: true, text: "invalid input", input_id: 42 },
    { event: "stream_end", text: "answer", turn_id: 42 },
    { event: "turn_end", context_window_tokens: "64000" },
  ]) {
    respond([event])
    await expect(fetchHistory("http://fixture", "token", "chat")).rejects.toThrow("Invalid history event")
  }
  respond([])
  expect((await fetchHistory("http://fixture", "token", "chat")).messages).toEqual([])
})

const usageApiUrl = "http://nanobot.test"
const usageApiToken = "usage-token"
const usageChatId = "usage/chat"
const usageThreadPath = "/api/sessions/websocket%3Ausage%2Fchat/webui-thread?limit=120&direction=latest"

function mockUsageResponses(...responses: Response[]) {
  const fetchMock = mock(async (_input: string | URL | Request, _init?: RequestInit) => {
    const response = responses.shift()
    if (!response) throw new Error("unexpected fetch")
    return response
  })
  globalThis.fetch = Object.assign(fetchMock, { preconnect: originalFetch.preconnect })
  return fetchMock
}

function usageThread(events: Array<Record<string, unknown>>) {
  return Response.json({
    schemaVersion: 3, projection: "events",
    events: events.map((event) => ({ chat_id: usageChatId, ...event })),
  })
}

function usageCompleted(turnId: string, fields: Record<string, unknown>) {
  return { event: "turn_end", turn_id: turnId, ...fields }
}

describe("fetchSessionUsage", () => {
  test("extracts latest deduplicated rounds, ignores invalid aggregates/noise, and picks latest valid context", async () => {
    {
      const rounds = Array.from({ length: 11 }, (_, index) => ({
        prompt_tokens: (index + 1) * 100,
        completion_tokens: index + 1,
      }))
      const fetchMock = mockUsageResponses(usageThread([
        usageCompleted("first", { projection_id: "first-a", round_usages: rounds.slice(0, 4) }),
        usageCompleted("first", { projection_id: "first-b", round_usages: rounds.slice(0, 4) }),
        usageCompleted("second", { projection_id: "second-a", round_usages: rounds.slice(4, 8) }),
        usageCompleted("second", { projection_id: "second-b", round_usages: rounds.slice(4, 8) }),
        usageCompleted("third", { round_usages: rounds.slice(8) }),
      ]))

      expect(await fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId)).toStrictEqual({
        context: null,
        rounds: rounds.slice(-8),
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0]?.[0]).toBe(`${usageApiUrl}${usageThreadPath}`)
      expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Authorization"))
        .toBe(`Bearer ${usageApiToken}`)
    }

    {
      mockUsageResponses(usageThread([
        usageCompleted("aggregate-only", { usage: { prompt_tokens: 90_000, total_tokens: 91_000 } }),
        usageCompleted("invalid-rounds", {
          usage: { prompt_tokens: 80_000, context_tokens: 12 },
          context_window_tokens: 1_000,
          round_usages: [null, {}, { completion_tokens: 2 }, { prompt_tokens: 0 },
            { prompt_tokens: -1 }, { prompt_tokens: "500" }],
        }),
      ]))

      expect(await fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId)).toStrictEqual({
        context: { tokens: 12, windowTokens: 1_000 },
        rounds: [],
      })
    }

    {
      const round = { prompt_tokens: 70, context_tokens: 999 }
      mockUsageResponses(usageThread([
        usageCompleted("old", { usage: { context_tokens: 100 }, context_window_tokens: 1_000 }),
        usageCompleted("context", {
          usage: { prompt_tokens: 50_000, context_tokens: 250 },
          context_window_tokens: 4_000,
        }),
        usageCompleted("newer", {
          usage: { prompt_tokens: 90_000, total_tokens: 91_000 },
          context_window_tokens: 100_000,
          round_usages: [round],
        }),
      ]))

      expect(await fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId)).toStrictEqual({
        context: { tokens: 250, windowTokens: 4_000 },
        rounds: [round],
      })
    }

    {
      const rounds = [{ prompt_tokens: 80 }, { prompt_tokens: 160, cached_tokens: 40 }]
      const noise = { usage: { context_tokens: 999 }, round_usages: [{ prompt_tokens: 999 }] }
      mockUsageResponses(usageThread([
        usageCompleted("usage-only", { usage: { context_tokens: 80 }, round_usages: [rounds[0]] }),
        usageCompleted("empty", {
          usage: { context_tokens: 160 }, context_window_tokens: 2_000,
          round_usages: [rounds[1]],
        }),
        { event: "delta", text: "still running", ...noise },
        { event: "stream_end", text: "unfinished turn", ...noise },
        { event: "message", kind: "tool_hint", text: "tool", ...noise },
        { event: "user_message", starts_turn: true, text: "question", ...noise },
      ]))

      expect(await fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId)).toStrictEqual({
        context: { tokens: 160, windowTokens: 2_000 },
        rounds,
      })
    }
  })

  test("handles compaction boundaries, zero context, missing/zero cache, and invalid capacities", async () => {
    const oldRound = { prompt_tokens: 800 }
    const newRound = { prompt_tokens: 120 }
    const old = usageCompleted("old", {
      usage: { context_tokens: 800 }, context_window_tokens: 1_000, round_usages: [oldRound],
    })
    const compaction = (phase: string) => ({
      event: "context_compaction", compaction_id: "compact-1", phase,
    })
    mockUsageResponses(
      usageThread([old, compaction("started")]),
      usageThread([old, compaction("failed")]),
      usageThread([old, compaction("succeeded")]),
      usageThread([old, compaction("succeeded"), usageCompleted("new", {
        usage: { context_tokens: 120 }, context_window_tokens: 2_000, round_usages: [newRound],
      })]),
    )

    for (const _phase of ["started", "failed"]) {
      expect(await fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId)).toStrictEqual({
        context: { tokens: 800, windowTokens: 1_000 }, rounds: [oldRound],
      })
    }
    expect(await fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId)).toStrictEqual({
      context: null, rounds: [oldRound],
    })
    expect(await fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId)).toStrictEqual({
      context: { tokens: 120, windowTokens: 2_000 }, rounds: [oldRound, newRound],
    })

    const rounds = [
      { prompt_tokens: 40 },
      { prompt_tokens: 80, cached_tokens: 0, cache_write_tokens: 0 },
    ]
    for (const capacity of [undefined, 0, -1]) {
      mockUsageResponses(usageThread([
        usageCompleted("old", { usage: { context_tokens: 88 }, context_window_tokens: 64_000 }),
        usageCompleted("latest", {
          usage: { context_tokens: 0 }, context_window_tokens: capacity, round_usages: rounds,
        }),
      ]))

      expect(await fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId)).toStrictEqual({
        context: { tokens: 0 }, rounds,
      })
    }
  })

  test("handles 404, missing credentials, and bounded 401 reauthentication retries", async () => {
    {
      const fetchMock = mockUsageResponses(new Response("missing", { status: 404 }))
      const reauthenticate = mock(async () => ({ apiUrl: usageApiUrl, apiToken: "fresh" }))
      const empty = { context: null, rounds: [] }

      expect(await fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId, reauthenticate)).toStrictEqual(empty)
      expect(await fetchSessionUsage("", usageApiToken, usageChatId, reauthenticate)).toStrictEqual(empty)
      expect(await fetchSessionUsage(usageApiUrl, "", usageChatId, reauthenticate)).toStrictEqual(empty)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(reauthenticate).not.toHaveBeenCalled()
    }

    {
      const fresh = { apiUrl: "http://refreshed.test", apiToken: "fresh-token" }
      const fetchMock = mockUsageResponses(
        new Response("expired", { status: 401 }),
        usageThread([usageCompleted("fresh", { usage: { context_tokens: 42 } })]),
      )
      const reauthenticate = mock(async (_rejectedToken: string) => fresh)

      expect(await fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId, reauthenticate)).toStrictEqual({
        context: { tokens: 42 }, rounds: [],
      })
      expect(reauthenticate).toHaveBeenCalledTimes(1)
      expect(reauthenticate).toHaveBeenCalledWith(usageApiToken)
      expect(fetchMock.mock.calls.map(([url, init]) => ({
        url: String(url), authorization: new Headers(init?.headers).get("Authorization"),
      }))).toEqual([
        { url: `${usageApiUrl}${usageThreadPath}`, authorization: `Bearer ${usageApiToken}` },
        { url: `${fresh.apiUrl}${usageThreadPath}`, authorization: `Bearer ${fresh.apiToken}` },
      ])
    }

    {
      const fetchMock = mockUsageResponses(...Array.from({ length: 3 }, () =>
        new Response("unauthorized", { status: 401 })))
      const reauthenticate = mock(async () => ({ apiUrl: usageApiUrl, apiToken: "still-rejected" }))

      await expect(fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId)).rejects.toThrow("HTTP 401")
      await expect(fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId, reauthenticate))
        .rejects.toThrow("HTTP 401")
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(reauthenticate).toHaveBeenCalledTimes(1)
      expect(reauthenticate).toHaveBeenCalledWith(usageApiToken)
    }
  })

  test("respects AbortSignal before request, across 401 retry, before 401 handling, and during refresh", async () => {
    {
      const controller = new AbortController()
      controller.abort()
      const fetchMock = mockUsageResponses()
      const reauthenticate = mock(async () => ({ apiUrl: usageApiUrl, apiToken: "fresh" }))
      await expect(fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId, reauthenticate, controller.signal))
        .rejects.toHaveProperty("name", "AbortError")
      expect(fetchMock).not.toHaveBeenCalled()
      expect(reauthenticate).not.toHaveBeenCalled()
    }

    {
      const controller = new AbortController()
      const fetchMock = mockUsageResponses(new Response(null, { status: 401 }), usageThread([]))
      const reauthenticate = mock(async () => ({ apiUrl: usageApiUrl, apiToken: "fresh" }))
      expect(await fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId, reauthenticate, controller.signal))
        .toEqual({ context: null, rounds: [] })
      expect(fetchMock.mock.calls.map(([, init]) => init?.signal))
        .toEqual([controller.signal, controller.signal])
    }

    {
      const controller = new AbortController()
      const fetchMock = mockUsageResponses(new Response(null, { status: 401 }))
      const reauthenticate = mock(async () => ({ apiUrl: usageApiUrl, apiToken: "fresh" }))
      const result = fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId, reauthenticate, controller.signal)
      controller.abort()
      await expect(result).rejects.toHaveProperty("name", "AbortError")
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(reauthenticate).not.toHaveBeenCalled()
    }

    {
      const controller = new AbortController()
      const fetchMock = mockUsageResponses(new Response(null, { status: 401 }))
      const reauthenticate = mock(async () => {
        controller.abort()
        return { apiUrl: usageApiUrl, apiToken: "fresh" }
      })
      await expect(fetchSessionUsage(usageApiUrl, usageApiToken, usageChatId, reauthenticate, controller.signal))
        .rejects.toHaveProperty("name", "AbortError")
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(reauthenticate).toHaveBeenCalledTimes(1)
    }
  })
})
