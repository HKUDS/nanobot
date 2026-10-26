import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RequestTimeoutError } from "@/lib/http";
import {
  changeAutomationChat,
  parseWebuiThreadPayload,
  cancelMcpOAuth,
  cancelSubagentTask,
  configureChannel,
  completeMcpOAuth,
  completeProviderOAuth,
  createModelConfiguration,
  createProviderSettings,
  deleteSkill,
  deleteModelConfiguration,
  deleteSession,
  fetchFilePreview,
  fetchFilePreviewAvailability,
  fetchAutomations,
  fetchAutomationChats,
  fetchAutomationRunResult,
  fetchCliApps,
  fetchInstalledCliApps,
  fetchMcpOAuthStatus,
  fetchMcpPresets,
  fetchPairingRequests,
  fetchMarketplaceSkillTrends,
  fetchNanobotFeatures,
  fetchProviderModels,
  fetchPromptIndex,
  fetchSessionAutomations,
  fetchSettings,
  fetchSettingsUsage,
  fetchSidebarState,
  fetchSkillDetail,
  fetchSkills,
  fetchSubagentTasks,
  fetchTrendingMarketplaceSkills,
  fetchWebuiThread,
  fetchWebuiThreadTraceDetail,
  fetchWorkspaces,
  importMcpConfig,
  installMarketplaceSkill,
  listSessions,
  listSlashCommands,
  loginProviderOAuth,
  logoutProviderOAuth,
  promoteSubagentTask,
  migrateModelConfigurations,
  disableNanobotFeature,
  enableNanobotFeature,
  runAutomationAction,
  runCliAppAction,
  runMcpPresetAction,
  saveCustomMcpServer,
  searchMarketplaceSkills,
  searchSessionHistory,
  startMcpOAuth,
  cancelChannelConnect,
  pollChannelConnect,
  startChannelConnect,
  updateAutomation,
  updateImageGenerationSettings,
  updateModelCallOrder,
  updateModelConfiguration,
  updateMcpServerTools,
  updateNetworkSafetySettings,
  testProviderConnection,
  updateProviderSettings,
  updateSkillEnabled,
  updateWebSearchSettings,
  validateChannel,
} from "@/lib/api";

const requestMutation = vi.fn();
const mutationTransport = {
  requestMutation: <T>(
    action: string,
    payload?: Record<string, unknown>,
    timeoutMs?: number,
  ) => requestMutation(action, payload, timeoutMs) as Promise<T>,
};

function resetMocks() {
  requestMutation.mockReset();
  requestMutation.mockResolvedValue({});
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        schemaVersion: 3,
        projection: "events",
        events: [],
      }),
    }),
  );
}

describe("webui API helpers", () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("parses server-owned read snapshots on the session list without a legacy-host fallback", async () => {
    const state = { generation: "g", latest: 8, read: 2 };
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ sessions: [
      { key: "websocket:valid", read_state: state },
      { key: "websocket:invalid", read_state: { ...state, read: "2" } },
      { key: "websocket:legacy" },
    ] }) } as Response);
    const rows = await listSessions("tok");
    expect(rows[0].readState).toEqual(state);
    expect(rows[1].readState).toBeUndefined();
    expect(rows[2].readState).toBeUndefined();
  });

  it("keeps the actual replay cursor distinct from total latest and validates both at the HTTP boundary", async () => {
    const body = { schemaVersion: 3, projection: "events", events: [],
      read_state: { generation: "g", latest: 8, read: 2 }, read_cursor: 3 };
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => body } as Response);
    expect(await fetchWebuiThread("tok", "websocket:chat")).toMatchObject(body);
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true,
      json: async () => ({ ...body, read_state: { ...body.read_state, generation: 1 }, read_cursor: "3" }) } as Response);
    const invalid = await fetchWebuiThread("tok", "websocket:chat");
    expect(invalid?.read_state).toBeUndefined();
    expect(invalid?.read_cursor).toBe(0);
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true,
      json: async () => ({ schemaVersion: 3, projection: "events", events: [] }) } as Response);
    expect((await fetchWebuiThread("tok", "websocket:chat"))?.read_cursor).toBe(0);
  });

  it("searches a full catalog page in one read, then stops at the global match limit", async () => {
    const ids = Array.from({ length: 9000 }, (_, i) => String(i).padStart(64, "0"));
    const batches: string[][] = [];
    vi.stubGlobal("fetch", async (_url: string, { body }: RequestInit) => {
      const { chatIds } = JSON.parse(String(body)) as { chatIds: string[] };
      batches.push(chatIds);
      expect(new Blob([String(body)]).size).toBeLessThan(320 * 1024);
      return Response.json({ matches: chatIds.slice(0, 60).map(chatId => ({ chatId })) });
    });
    const { matches } = await searchSessionHistory("token", "查询", ids, new AbortController().signal);
    expect(batches.map(b => b.length)).toEqual([4096, 4096]);
    expect(matches.map(m => m.chatId)).toEqual([...ids.slice(0, 60), ...ids.slice(4096, 4136)]);
  });

  it("follows ranked channel suffixes until no unscanned chat can displace a top-100 hit", async () => {
    const native = Array.from({ length: 100 }, (_, i) => `chat-${i}`);
    const [first, second, last] = ["channel.z", "channel.a", "channel.m"];
    const ids = [first, native[0], second, ...native.slice(1, 98), last, ...native.slice(98)];
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ matches: native.map(chatId => ({ chatId })) }))
      .mockResolvedValueOnce(Response.json({ matches: [{ chatId: first }], nextChannel: second }))
      .mockResolvedValueOnce(Response.json({ matches: [{ chatId: second }], nextChannel: last }));
    vi.stubGlobal("fetch", fetch);
    const { matches } = await searchSessionHistory("token", "body", ids, new AbortController().signal);
    expect(fetch.mock.calls.map(([, req]) => JSON.parse(String(req?.body)).chatIds)).toEqual([
      native, [first, second, last], [second, last],
    ]);
    expect(matches.map(m => m.chatId)).toEqual(ids.slice(0, 100));
  });

  it("publishes native hits beyond a full channel batch even when the channel read fails", async () => {
    const channels = Array.from({ length: 4096 }, (_, i) => `channel.room${i}`);
    const publish = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_, init) => {
      const { chatIds } = JSON.parse(String(init?.body));
      if (chatIds.some((id: string) => id.startsWith("channel."))) return new Response("Channel failed", { status: 503 });
      return Response.json({ matches: [{ chatId: "native" }] });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(searchSessionHistory("token", "body", [...channels, "native"], new AbortController().signal, publish))
      .rejects.toThrow("Channel failed");
    expect(publish).toHaveBeenCalledWith([{ chatId: "native" }]);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).chatIds).toEqual(["native"]);
  });

  it("yields a long channel to later chats and resumes it alone without changing result rank", async () => {
    const [first, long, last] = ["channel.a", "channel.b", "channel.c"];
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ matches: [{ chatId: first }], nextChannel: long, channelCursor: "page1" }))
      .mockResolvedValueOnce(Response.json({ matches: [{ chatId: last }] }))
      .mockResolvedValueOnce(Response.json({ matches: [], nextChannel: long, channelCursor: "page2" }))
      .mockResolvedValueOnce(Response.json({ matches: [{ chatId: long }] }));
    vi.stubGlobal("fetch", fetch);
    const progress: string[][] = [];
    const ids = [first, long, last];
    await searchSessionHistory("token", "body", ids, new AbortController().signal, hits => progress.push(hits.map(h => h.chatId)));
    expect(progress).toEqual([[first], [first, last], ids]);
    expect(fetch.mock.calls.map(([, req]) => JSON.parse(String(req?.body)))).toEqual([
      { query: "body", chatIds: ids }, { query: "body", chatIds: [last] },
      { query: "body", chatIds: [long], channelCursor: "page1" }, { query: "body", chatIds: [long], channelCursor: "page2" },
    ]);
  });

  it.each([
    [["chat", "channel.a", "channel.b"], "channel.b"],
    [["channel.a", "channel.b"], "channel.a"],
    [["channel.a"], "channel.other"],
    [["channel.a", "chat"], "chat"],
    [["channel.a"], ""],
    [["channel.a"], null],
  ] as const)("rejects a malformed channel cursor for %j: %j", async (ids, nextChannel) => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ matches: [], nextChannel }));
    vi.stubGlobal("fetch", fetch);
    await expect(searchSessionHistory("token", "body", [...ids], new AbortController().signal)).rejects.toThrow(/cursor/i);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("stops if a channel page repeats its checkpoint", async () => {
    const read = vi.fn(async () => Response.json({ matches: [], nextChannel: "channel.a", channelCursor: "same" }));
    vi.stubGlobal("fetch", read);
    await expect(searchSessionHistory("token", "body", ["channel.a"], new AbortController().signal)).rejects.toThrow(/cursor/i);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("splits longer channel aliases by request size without dropping or reordering them", async () => {
    const ids = Array.from({ length: 350 }, (_, i) => `channel.${"x".repeat(1800)}${i}`);
    const batches: string[][] = [];
    vi.stubGlobal("fetch", async (_url: string, { body }: RequestInit) => {
      expect(new Blob([String(body)]).size).toBeLessThanOrEqual(320 * 1024);
      batches.push(JSON.parse(String(body)).chatIds);
      return Response.json({ matches: [] });
    });
    await searchSessionHistory("token", "查".repeat(256), ids, new AbortController().signal);
    expect(batches).toHaveLength(2);
    expect(batches.flat()).toEqual(ids);
  });

  it("submits a single oversized ID once and propagates the gateway rejection", async () => {
    const id = "a".repeat(320 * 1024);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ error: "Request too large" }, { status: 413 }));
    vi.stubGlobal("fetch", fetch);
    await expect(searchSessionHistory("token", "body", [id], new AbortController().signal)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).chatIds).toEqual([id]);
  });

  it("fetches WebUI thread snapshots with pagination, 304 revalidation, and deferred trace details", async () => {
    await fetchWebuiThread("tok", "websocket:chat-1");
    expect(fetch).toHaveBeenCalledWith(
      "/api/sessions/websocket%3Achat-1/webui-thread?include_model_requests=1&context_graph_encoding=references-v1",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
        credentials: "same-origin",
        cache: "no-store",
      }),
    );

    resetMocks();
    await fetchWebuiThread("tok", "websocket:chat-1", {
      limit: 120,
      before: "abc+/=",
    });
    expect(fetch).toHaveBeenCalledWith(
      "/api/sessions/websocket%3Achat-1/webui-thread?limit=120&before=abc%2B%2F%3D&include_model_requests=1&context_graph_encoding=references-v1",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
        credentials: "same-origin",
      }),
    );

    resetMocks();
    const cached = {
      schemaVersion: 3,
      revision: "rev-1",
      projection: "events" as const,
      events: [],
    };
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 304,
    } as Response);
    await expect(fetchWebuiThread("tok", "websocket:chat-1", {
      revision: cached.revision,
      cached,
    })).resolves.toBe(cached);
    expect(fetch).toHaveBeenCalledWith(
      "/api/sessions/websocket%3Achat-1/webui-thread?include_model_requests=1&context_graph_encoding=references-v1",
      expect.objectContaining({
        headers: {
          Authorization: "Bearer tok",
          "If-None-Match": '"rev-1"',
        },
        cache: "no-store",
      }),
    );

    resetMocks();
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        message_id: "history-aaaaaaaaaaaaaaaaaaaa",
        events: [],
      }),
    } as Response);
    await fetchWebuiThreadTraceDetail(
      "tok",
      "websocket:chat-1",
      "9.history-aaaaaaaaaaaaaaaaaaaa",
    );
    expect(fetch).toHaveBeenCalledWith(
      "/api/sessions/websocket%3Achat-1/webui-thread/trace-detail?ref=9.history-aaaaaaaaaaaaaaaaaaaa",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
        credentials: "same-origin",
        cache: "no-store",
      }),
    );
  });

  it("aborts a WebUI thread request when its caller signal is aborted", async () => {
    const request: { signal?: AbortSignal | null } = {};
    vi.mocked(fetch).mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      request.signal = init?.signal;
      request.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    }));
    const controller = new AbortController();

    const pending = fetchWebuiThread("tok", "websocket:chat-1", {
      signal: controller.signal,
    });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(request.signal?.aborted).toBe(true);
  });

  it("revalidates prompt summaries and replaces only the changed suffix", async () => {
    const prompt = { id: "u1", inputId: "user:t1", preview: "question", answerPreview: "", cursor: "cursor", turnId: "t1", createdAt: 1 };
    const cached = { revision: "first", prompts: [prompt] };
    const signal = new AbortController().signal;
    vi.mocked(fetch).mockResolvedValueOnce({ status: 304 } as Response);
    await expect(fetchPromptIndex("tok", "websocket:chat-1", signal, cached)).resolves.toBe(cached);
    expect(fetch).toHaveBeenLastCalledWith("/api/sessions/websocket%3Achat-1/webui-thread/prompts?since=first",
      expect.objectContaining({ headers: { Authorization: "Bearer tok", "If-None-Match": '"first"' }, cache: "no-store" }));
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({
      revision: "second", replaceFrom: 1, prompts: [{ ...prompt, id: "u2" }],
    }) } as Response);
    const appended = await fetchPromptIndex("tok", "websocket:chat-1", signal, cached);
    expect(appended.prompts.map((item) => item.id)).toEqual(["u1", "u2"]);
    expect(appended.prompts[1].inputId).toBe("user:t1");
    expect(appended.prompts[0]).toBe(prompt);
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ revision: "third", replaceFrom: 1, prompts: [] }) } as Response);
    expect((await fetchPromptIndex("tok", "websocket:chat-1", signal, appended)).prompts).toEqual([prompt]);
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ replaceFrom: 2, prompts: [] }) } as Response);
    await expect(fetchPromptIndex("tok", "websocket:chat-1", signal, cached)).rejects.toThrow("Invalid prompt index revision");
  });

  it("validates stream identity, projection receipts, and text snapshot coverage on thread events", async () => {
    const validMetadata = [
      {},
      { stream_id: "answer-1" },
      { stream_id: "answer-1", text_from_seq: 2 },
      { projection_receipts: [] },
      { stream_id: "answer-1", projection_receipts: [{ turn_id: "turn-1", ranges: [[1, 3], [5, 5]] }] },
    ];
    for (const metadata of validMetadata) {
      resetMocks();
      const event = { event: "stream_end", chat_id: "chat-1", text: "Reply", turn_id: "turn-1", turn_seq: 6, ...metadata };
      vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({
        schemaVersion: 3, projection: "events", events: [event],
      })));
      await expect(fetchWebuiThread("tok", "websocket:chat-1"), `valid metadata ${JSON.stringify(metadata)}`)
        .resolves.toMatchObject({ events: [event] });
    }

    const invalidMetadata = [
      { stream_id: 123 },
      { projection_receipts: null },
      { projection_receipts: [{ turn_id: "", ranges: [[1, 2]] }] },
      { projection_receipts: [{ turn_id: "turn-1", ranges: [[2, 1]] }] },
      { projection_receipts: [{ turn_id: "turn-1", ranges: [[1]] }] },
      { projection_receipts: [{ turn_id: "turn-1", ranges: [[-1, 2]] }] },
      { projection_receipts: [{ turn_id: "turn-1", ranges: [[1, 2.5]] }] },
    ];
    for (const metadata of invalidMetadata) {
      resetMocks();
      vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({
        schemaVersion: 3,
        projection: "events",
        events: [{ event: "stream_end", chat_id: "chat-1", text: "Reply", ...metadata }],
      })));
      await expect(fetchWebuiThread("tok", "websocket:chat-1"), `invalid metadata ${JSON.stringify(metadata)}`)
        .rejects.toThrow("Invalid WebUI thread event metadata");
    }

    for (const event of ["stream_end", "reasoning_end"] as const) {
      const payload = (fields: Record<string, unknown>) => ({
        schemaVersion: 3,
        projection: "events",
        events: [{ event, chat_id: "chat-1", turn_id: "turn-1", turn_seq: 6, text: "Reply", ...fields }],
      });
      expect(parseWebuiThreadPayload(payload({ text_from_seq: 2 })).events[0], `${event} valid text_from_seq`)
        .toMatchObject({ text_from_seq: 2, turn_seq: 6 });
      for (const fields of [
        { text_from_seq: -1 },
        { text_from_seq: 7 },
        { text_from_seq: 2.5 },
        { text_from_seq: 2, turn_seq: undefined },
      ]) {
        expect(() => parseWebuiThreadPayload(payload(fields)), `${event} ${JSON.stringify(fields)}`)
          .toThrow(`Invalid WebUI thread projection event: ${event}`);
      }
    }
  });

  it("validates recorded response sources on thread events", async () => {
    const invalidSources = [
      null,
      "backup",
      [null],
      [{ provider: "xai", model: "grok" }],
      [{ provider: "xai", model: "grok", preset: "backup", fallback: "true" }],
    ];
    for (const response_sources of invalidSources) {
      resetMocks();
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          schemaVersion: 3,
          projection: "events",
          events: [{ event: "message", chat_id: "chat-1", text: "Reply", response_sources }],
        }),
      } as Response);
      await expect(fetchWebuiThread("tok", "websocket:chat-1"), `invalid response_sources ${JSON.stringify(response_sources)}`)
        .rejects.toThrow("Invalid WebUI thread event metadata");
    }

    const validSources = [
      undefined,
      [],
      [{ provider: "xai", model: "grok", preset: "snapshot", fallback: true }],
      [{ provider: "xai", model: "grok", preset: "legacy snapshot" }],
    ];
    for (const response_sources of validSources) {
      resetMocks();
      const event = { event: "stream_end", chat_id: "chat-1", text: "Reply", response_sources, response_input_ids: ["session-message:received"] };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ schemaVersion: 3, projection: "events", events: [event] }),
      } as Response);
      await expect(fetchWebuiThread("tok", "websocket:chat-1"), `valid response_sources ${JSON.stringify(response_sources)}`)
        .resolves.toMatchObject({ events: [event] });
    }
  });

  it("validates canonical thread payloads, answer recovery, and deferred trace metadata", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        schemaVersion: 3,
        projection: "events",
        events: [{ event: "file_edit", chat_id: "chat-1", edits: [{ tool: "edit_file" }] }],
      }),
    } as Response);
    await expect(fetchWebuiThread("tok", "websocket:chat-1")).rejects.toThrow(
      "Invalid WebUI thread projection event: file_edit",
    );

    resetMocks();
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ schemaVersion: 3, messages: [] }),
    } as Response);
    await expect(fetchWebuiThread("tok", "websocket:chat-1")).rejects.toThrow(
      "Invalid WebUI thread events",
    );

    const payload = {
      schemaVersion: 3,
      projection: "events",
      events: [],
      page: { record_range: { turn: 0, start: 2, end: 4002 }, recovered_answers: true },
    };
    expect(parseWebuiThreadPayload(payload).page).toEqual(payload.page);
    expect(() => parseWebuiThreadPayload({ ...payload, page: { ...payload.page, recovered_answers: "true" } }))
      .toThrow("Invalid WebUI thread answer recovery");

    resetMocks();
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        schemaVersion: 3,
        projection: "events",
        events: [{
          event: "message",
          chat_id: "chat-1",
          text: "exec(…)",
          kind: "progress",
          trace_detail: {
            ref: "2.history-aaaaaaaaaaaaaaaaaaaa",
            bytes: 40_000,
            traceCount: 1,
          },
        }],
      }),
    } as Response);
    await expect(fetchWebuiThread("tok", "websocket:chat-1")).resolves.toMatchObject({
      events: [{ trace_detail: { bytes: 40_000, traceCount: 1 } }],
    });

    resetMocks();
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        schemaVersion: 3,
        projection: "events",
        events: [{
          event: "message",
          chat_id: "chat-1",
          text: "exec(…)",
          kind: "progress",
          trace_detail: { ref: "bad", bytes: "many", traceCount: 1 },
        }],
      }),
    } as Response);
    await expect(fetchWebuiThread("tok", "websocket:chat-1")).rejects.toThrow(
      "Invalid WebUI thread projection event: message",
    );
  });

  it("fetches file previews and probes availability", async () => {
    await fetchFilePreview("tok", "websocket:chat-1", "/tmp/project/hook.py:12");
    expect(fetch).toHaveBeenCalledWith(
      "/api/sessions/websocket%3Achat-1/file-preview?path=%2Ftmp%2Fproject%2Fhook.py%3A12",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
        credentials: "same-origin",
      }),
    );

    resetMocks();
    await expect(
      fetchFilePreviewAvailability("tok", "websocket:chat-1", "notes/ready.md"),
    ).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      "/api/sessions/websocket%3Achat-1/file-preview?path=notes%2Fready.md&probe=1",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
        credentials: "same-origin",
      }),
    );

    resetMocks();
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ available: false }),
    } as Response);
    await expect(
      fetchFilePreviewAvailability("tok", "websocket:chat-1", "notes/missing.md"),
    ).resolves.toBe(false);
  });

  it("reads authenticated gateway GET endpoints with selected and default base paths", async () => {
    const endpoints = [
      ["/api/webui/automations", fetchAutomations],
      ["/api/webui/sidebar-state", fetchSidebarState],
      ["/api/webui/skills", fetchSkills],
      ["/api/settings/cli-apps", fetchCliApps],
      ["/api/settings/cli-apps?installed_only=1", fetchInstalledCliApps],
      ["/api/settings/nanobot-features", fetchNanobotFeatures],
      ["/api/settings/pairing", fetchPairingRequests],
      ["/api/settings/mcp-presets", fetchMcpPresets],
    ] as const;

    for (const [path, read] of endpoints) {
      resetMocks();
      const payload = { example: "gateway response" };
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => payload } as Response);
      await expect(read("tok", "/base"), path).resolves.toEqual(payload);
      expect(fetch, path).toHaveBeenCalledWith(`/base${path}`, expect.objectContaining({
        headers: { Authorization: "Bearer tok" }, credentials: "same-origin",
      }));
    }

    resetMocks();
    const sidebarState = {
      schema_version: 1,
      pinned_keys: ["websocket:chat-1"],
      session_order: ["websocket:chat-1", "websocket:old"],
      title_overrides: { "websocket:chat-1": "Release" },
      project_name_overrides: { "/Users/me/nanobot": "Core" },
      tags_by_key: {},
      collapsed_groups: {},
      view: {
        density: "compact" as const,
        show_archived: true,
        sort: "updated_desc" as const,
      },
      updated_at: null,
    };
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => sidebarState,
    } as Response);
    await expect(fetchSidebarState("tok")).resolves.toEqual(sidebarState);
    expect(fetch).toHaveBeenCalledWith(
      "/api/webui/sidebar-state",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
      }),
    );

    resetMocks();
    const workspacesPayload = {
      schema_version: 1,
      default_access_mode: "default" as const,
      default_scope: {
        project_path: "/tmp/workspace",
        project_name: "workspace",
        access_mode: "restricted" as const,
        restrict_to_workspace: true,
      },
      controls: {
        can_change_project: true,
      },
    };
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => workspacesPayload,
    } as Response);
    await expect(fetchWorkspaces("tok")).resolves.toEqual(workspacesPayload);
    expect(fetch).toHaveBeenCalledWith(
      "/api/workspaces",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
      }),
    );
  });

  it("fetches session automations, run results, and chat choices over HTTP", async () => {
    await fetchSessionAutomations("tok", "websocket:chat-1");
    expect(fetch).toHaveBeenCalledWith(
      "/api/sessions/websocket%3Achat-1/automations",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
      }),
    );

    resetMocks();
    const resultController = new AbortController();
    await fetchAutomationRunResult("tok", "task/id", 1234, "cron", resultController.signal);
    expect(fetch).toHaveBeenCalledWith(
      "/api/webui/automations/result?id=task%2Fid&run_at_ms=1234&kind=cron",
      expect.objectContaining({ headers: { Authorization: "Bearer tok" }, signal: expect.any(AbortSignal) }),
    );

    resetMocks();
    const chatsController = new AbortController();
    await fetchAutomationChats("tok", "task/id", chatsController.signal);
    expect(fetch).toHaveBeenCalledWith(
      "/api/webui/automations/chats?id=task%2Fid",
      expect.objectContaining({ headers: { Authorization: "Bearer tok" }, signal: expect.any(AbortSignal) }),
    );
  });

  it("serializes automation chat changes, actions, and updates over WebSocket", async () => {
    const chatValues = { target_id: "opaque-id", revision: "reviewed-version", message: "Reviewed prompt" };
    await changeAutomationChat(mutationTransport, "task/id", chatValues);
    expect(requestMutation).toHaveBeenCalledWith("automation.change_chat", { id: "task/id", values: chatValues }, 20_000);
    expect(fetch).not.toHaveBeenCalled();

    resetMocks();
    await runAutomationAction(mutationTransport, "disable", "job 1/2");
    expect(requestMutation).toHaveBeenCalledWith(
      "automation.disable",
      { id: "job 1/2" },
      20_000,
    );

    resetMocks();
    const updateValues = {
      name: "每日测验",
      message: "Ask 今日 quiz",
      schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" },
    } as const;
    await updateAutomation(mutationTransport, "job 1/2", updateValues);
    expect(requestMutation).toHaveBeenCalledWith(
      "automation.update",
      { id: "job 1/2", values: updateValues },
      20_000,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("serializes channel validation, configuration, and connect envelopes over WebSocket", async () => {
    await validateChannel(
      mutationTransport,
      "slack",
      { "channels.slack.botToken": "xoxb-test" },
      { instanceId: "default" },
    );
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.channel.validate",
      {
        name: "slack",
        instance_id: "default",
        values: { "channels.slack.botToken": "xoxb-test" },
      },
      20_000,
    );
    expect(fetch).not.toHaveBeenCalled();

    resetMocks();
    await configureChannel(
      mutationTransport,
      "discord",
      { "channels.discord.token": "saved-secret" },
      { enable: true },
    );
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.channel.configure",
      {
        name: "discord",
        enable: true,
        values: { "channels.discord.token": "saved-secret" },
      },
      150_000,
    );
    expect(fetch).not.toHaveBeenCalled();

    resetMocks();
    await startChannelConnect(mutationTransport, "weixin", { force: true });
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.channel.connect.start",
      { channel: "weixin", force: true },
      150_000,
    );

    await pollChannelConnect(mutationTransport, "weixin", "session+/=");
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.channel.connect.poll",
      { channel: "weixin", session_id: "session+/=" },
      150_000,
    );

    await cancelChannelConnect(mutationTransport, "weixin", "session+/=");
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.channel.connect.cancel",
      { channel: "weixin", session_id: "session+/=" },
      20_000,
    );

    await startChannelConnect(mutationTransport, "plugin-chat", {
      region: "eu",
      interactive: false,
      channel: "another-channel",
    });
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.channel.connect.start",
      { channel: "plugin-chat", region: "eu", interactive: false },
      150_000,
    );
  });

  it("fetches skill details, marketplace search, trending, and trends", async () => {
    await fetchSkillDetail("tok", "current web");
    expect(fetch).toHaveBeenCalledWith(
      "/api/webui/skills/current%20web",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
      }),
    );

    resetMocks();
    await searchMarketplaceSkills("tok", "React & testing");
    expect(fetch).toHaveBeenCalledWith(
      "/api/webui/skills/search?q=React+%26+testing&provider=all",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
      }),
    );

    resetMocks();
    await fetchTrendingMarketplaceSkills("tok", "skillhub");
    expect(fetch).toHaveBeenCalledWith(
      "/api/webui/skills/trending?provider=skillhub",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
      }),
    );

    resetMocks();
    await fetchMarketplaceSkillTrends("tok", [
      "vercel-labs/skills/find-skills",
      "acme/skills/react",
    ]);
    expect(fetch).toHaveBeenCalledWith(
      "/api/webui/skills/trends?id=vercel-labs%2Fskills%2Ffind-skills&id=acme%2Fskills%2Freact",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
      }),
    );
  });

  it("installs, updates, and deletes skills over WebSocket", async () => {
    await installMarketplaceSkill(
      mutationTransport,
      "skillhub",
      "@tencent/skills",
      "ima-skills",
      "1.1.8",
    );
    expect(requestMutation).toHaveBeenCalledWith(
      "skill.install",
      {
        provider: "skillhub",
        source: "@tencent/skills",
        skill: "ima-skills",
        version: "1.1.8",
      },
      150_000,
    );

    resetMocks();
    await updateSkillEnabled(mutationTransport, "custom skill", false);
    expect(requestMutation).toHaveBeenLastCalledWith(
      "skill.update",
      { name: "custom skill", enabled: false },
      20_000,
    );

    await deleteSkill(mutationTransport, "custom skill");
    expect(requestMutation).toHaveBeenLastCalledWith(
      "skill.delete",
      { name: "custom skill" },
      20_000,
    );
  });

  it("deletes sessions with optional confirmed automation IDs", async () => {
    await deleteSession(mutationTransport, "websocket:chat-1");
    expect(requestMutation).toHaveBeenCalledWith(
      "session.delete",
      { key: "websocket:chat-1" },
      20_000,
    );

    resetMocks();
    await deleteSession(mutationTransport, "websocket:chat-1", { confirmedAutomationIds: ["job-1"] });
    expect(requestMutation).toHaveBeenCalledWith(
      "session.delete",
      { key: "websocket:chat-1", confirmed_automation_ids: ["job-1"] },
      20_000,
    );
  });

  it("shares only pending settings reads within the same client", async () => {
    const pending: ((response: Response) => void)[] = [];
    vi.mocked(fetch).mockImplementation(() => new Promise<Response>((resolve) => pending.push(resolve)));
    const first = fetchSettings("tok", "", mutationTransport);
    expect(fetchSettings("tok", "", mutationTransport)).toBe(first);
    const other = fetchSettings("tok", "", { requestMutation });
    expect(fetch).toHaveBeenCalledTimes(2);
    pending[0]({ ok: true, json: async () => ({ version: { current: "first" } }) } as Response);
    pending[1]({ ok: true, json: async () => ({ version: { current: "other" } }) } as Response);
    expect((await first).version?.current).toBe("first");
    expect((await other).version?.current).toBe("other");
    const refreshed = fetchSettings("tok", "", mutationTransport);
    expect(fetch).toHaveBeenCalledTimes(3);
    pending[2]({ ok: true, json: async () => ({ version: { current: "refreshed" } }) } as Response);
    expect((await refreshed).version?.current).toBe("refreshed");
  });

  it("fetches settings usage and reuses unchanged usage on 304", async () => {
    await fetchSettingsUsage("tok");
    expect(fetch).toHaveBeenCalledWith(
      "/api/settings/usage",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
      }),
    );

    resetMocks();
    const cached = { days: [], revision: "models" };
    const json = vi.fn();
    vi.mocked(fetch).mockResolvedValue({ status: 304, json } as unknown as Response);
    expect(await fetchSettingsUsage("tok", { details: true, cached })).toBe(cached);
    expect(fetch).toHaveBeenCalledWith("/api/settings/usage?details=true", expect.objectContaining({
      headers: { Authorization: "Bearer tok", "If-None-Match": 'W/"models"' },
    }));
    expect(json).not.toHaveBeenCalled();
  });

  it("serializes model configuration CRUD, migration, and call order", async () => {
    await createModelConfiguration(mutationTransport, {
      name: "Fast writing",
      provider: "openai",
      model: "openai/gpt-4.1-mini",
      maxTokens: 4096,
      contextWindowTokens: 128000,
      temperature: 0.4,
      reasoningEffort: "high",
    });
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.model_configuration.create",
      {
        name: "Fast writing",
        provider: "openai",
        model: "openai/gpt-4.1-mini",
        append_to_order: true,
        include_usage: false,
        max_tokens: 4096,
        context_window_tokens: 128000,
        temperature: 0.4,
        reasoning_effort: "high",
      },
      20_000,
    );

    resetMocks();
    await updateModelConfiguration(mutationTransport, {
      name: "codex",
      newName: "Codex",
      provider: "openai_codex",
      model: "openai-codex/gpt-5.5",
      maxTokens: 8192,
      contextWindowTokens: 65536,
      temperature: 0,
      reasoningEffort: null,
    });
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.model_configuration.update",
      {
        name: "codex",
        include_usage: false,
        new_name: "Codex",
        provider: "openai_codex",
        model: "openai-codex/gpt-5.5",
        max_tokens: 8192,
        context_window_tokens: 65536,
        temperature: 0,
        reasoning_effort: "",
      },
      20_000,
    );

    resetMocks();
    await deleteModelConfiguration(mutationTransport, "spare");
    await migrateModelConfigurations(mutationTransport);
    expect(requestMutation).toHaveBeenNthCalledWith(
      1,
      "settings.model_configuration.delete",
      { name: "spare" },
      20_000,
    );
    expect(requestMutation).toHaveBeenNthCalledWith(
      2,
      "settings.model_configuration.migrate",
      {},
      20_000,
    );

    resetMocks();
    await updateModelCallOrder(mutationTransport, ["backup", "primary"]);
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.model_call_order.update",
      { order: ["backup", "primary"] },
      20_000,
    );
  });

  it("surfaces HTML fallback, JSON API, and WebSocket mutation errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
        text: async () => "<!doctype html><html></html>",
      }),
    );
    await expect(fetchSettings("tok")).rejects.toMatchObject({
      status: 200,
      message: "Gateway returned WebUI HTML instead of JSON. Restart nanobot gateway and try again.",
    });

    resetMocks();
    requestMutation.mockRejectedValueOnce(
      Object.assign(new Error("npm error ENOTEMPTY"), { status: 500 }),
    );
    await expect(
      runCliAppAction(mutationTransport, "install", "hyperframes"),
    ).rejects.toMatchObject({
      status: 500,
      message: "npm error ENOTEMPTY",
    });

    resetMocks();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify({ error: "Paste the complete callback URL." }),
      }),
    );
    await expect(fetchMcpOAuthStatus("tok", "flow-123")).rejects.toMatchObject({
      status: 400,
      message: "Paste the complete callback URL.",
    });
  });

  it("times out when an API request never responds", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));

    const pending = expect(listSessions("tok")).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(20_000);

    await pending;
  });

  it("sends unsaved provider checks only over the authenticated WebSocket", async () => {
    const draft = { provider: "minimax", apiKey: "draft-key", apiBase: "https://api.minimax.cn/v1" };
    requestMutation.mockResolvedValueOnce({ status: "ok", ok: true, provider: "minimax", model_count: 1 });
    await expect(testProviderConnection(mutationTransport, draft)).resolves.toEqual({ status: "ok", ok: true, provider: "minimax", model_count: 1 });
    expect(requestMutation).toHaveBeenCalledWith("settings.provider.test", draft, 20_000);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("serializes provider updates, custom creation, and fetches provider models", async () => {
    await updateProviderSettings(mutationTransport, {
      provider: "openrouter",
      apiKey: "sk-or-test",
      apiBase: "https://openrouter.ai/api/v1",
    });
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.provider.update",
      {
        provider: "openrouter",
        apiKey: "sk-or-test",
        apiBase: "https://openrouter.ai/api/v1",
      },
      20_000,
    );
    expect(fetch).not.toHaveBeenCalled();

    resetMocks();
    await updateProviderSettings(mutationTransport, {
      provider: "xai_grok",
      use_proxy: true,
      extraBody: '{"tools":[]}',
    });
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.provider.update",
      {
        provider: "xai_grok",
        use_proxy: true,
        extraBody: '{"tools":[]}',
      },
      20_000,
    );

    resetMocks();
    const update = {
      name: "Company Gateway",
      apiKey: "sk-company",
      apiBase: "https://gateway.example/v1",
      extraHeaders: '{"X-Tenant":"engineering"}',
      extraBody: '{"service_tier":"priority"}',
      extraQuery: '{"api-version":"2026-01-01"}',
      use_proxy: true,
      thinkingStyle: "enable_thinking",
    };
    await createProviderSettings(mutationTransport, update);
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.provider.create",
      update,
      20_000,
    );

    resetMocks();
    await fetchProviderModels("tok", "deepseek");
    expect(fetch).toHaveBeenCalledWith(
      "/api/settings/provider-models?provider=deepseek",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
      }),
    );
  });

  it("serializes provider OAuth login and logout actions", async () => {
    await loginProviderOAuth(mutationTransport, "openai_codex");
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.provider.oauth_login",
      { provider: "openai_codex" },
      20_000,
    );

    await loginProviderOAuth(mutationTransport, "openai_codex", true);
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.provider.oauth_login",
      { provider: "openai_codex", remote_browser: true },
      20_000,
    );

    await completeProviderOAuth(mutationTransport, "xai_grok", "flow-123");
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.provider.oauth_complete",
      { provider: "xai_grok", flow_id: "flow-123" },
      20_000,
    );

    await completeProviderOAuth(
      mutationTransport,
      "xai_grok",
      "flow-123",
      "secret",
    );
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.provider.oauth_complete",
      { provider: "xai_grok", flow_id: "flow-123", authorization_response: "secret" },
      20_000,
    );

    await completeProviderOAuth(
      mutationTransport,
      "openai_codex",
      "flow-codex",
      "http://localhost:1455/auth/callback?code=secret&state=test",
    );
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.provider.oauth_complete",
      {
        provider: "openai_codex",
        flow_id: "flow-codex",
        authorization_response: "http://localhost:1455/auth/callback?code=secret&state=test",
      },
      20_000,
    );

    await logoutProviderOAuth(mutationTransport, "openai_codex");
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.provider.oauth_logout",
      { provider: "openai_codex" },
      20_000,
    );
  });

  it("serializes web search, network safety, and image generation settings updates", async () => {
    await updateWebSearchSettings(mutationTransport, {
      provider: "searxng",
      baseUrl: "https://search.example.com",
      maxResults: 8,
      timeout: 45,
      useJinaReader: false,
    });
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.web_search.update",
      {
        provider: "searxng",
        base_url: "https://search.example.com",
        max_results: 8,
        timeout: 45,
        use_jina_reader: false,
      },
      20_000,
    );

    resetMocks();
    await updateNetworkSafetySettings(mutationTransport, {
      webuiAllowLocalServiceAccess: false,
      webuiDefaultAccessMode: "full",
    });
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.network_safety.update",
      {
        webui_allow_local_service_access: false,
        webui_default_access_mode: "full",
      },
      20_000,
    );

    resetMocks();
    await updateImageGenerationSettings(mutationTransport, {
      enabled: true,
      provider: "openrouter",
      model: "openai/gpt-5.4-image-2",
      defaultAspectRatio: "16:9",
      defaultImageSize: "2K",
      maxImagesPerTurn: 3,
    });
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.image_generation.update",
      {
        enabled: true,
        provider: "openrouter",
        model: "openai/gpt-5.4-image-2",
        default_aspect_ratio: "16:9",
        default_image_size: "2K",
        max_images_per_turn: 3,
      },
      20_000,
    );
  });

  it("serializes CLI app actions and optional feature toggles", async () => {
    await runCliAppAction(mutationTransport, "install", "gimp");
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.cli_app.install",
      { name: "gimp" },
      150_000,
    );

    resetMocks();
    await enableNanobotFeature(mutationTransport, "matrix");
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.feature.enable",
      { name: "matrix" },
      150_000,
    );

    await enableNanobotFeature(mutationTransport, "whatsapp", { installOnly: true });
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.feature.enable",
      { name: "whatsapp", install_only: true },
      150_000,
    );

    await disableNanobotFeature(mutationTransport, "matrix");
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.feature.disable",
      { name: "matrix" },
      20_000,
    );
  });

  it("serializes MCP preset actions, OAuth lifecycle, and explicit proxy flags", async () => {
    await runMcpPresetAction(mutationTransport, "enable", "browserbase", {
      browserbase_api_key: "bb_live_test",
    });
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.mcp.enable",
      { name: "browserbase", browserbase_api_key: "bb_live_test" },
      20_000,
    );

    await startMcpOAuth(mutationTransport, "notion", true);
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.mcp.oauth_start",
      { name: "notion", reset: true },
      30_000,
    );

    await fetchMcpOAuthStatus("tok", "flow-123");
    expect(fetch).toHaveBeenCalledWith(
      "/api/settings/mcp-oauth/status?flow_id=flow-123",
      expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
    );

    const callbackUrl =
      "http://127.0.0.1:8765/auth/mcp/callback?code=secret&state=state-123";
    await completeMcpOAuth(mutationTransport, "flow-123", callbackUrl);
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.mcp.oauth_complete",
      { flow_id: "flow-123", callback_url: callbackUrl },
      20_000,
    );

    await cancelMcpOAuth(mutationTransport, "flow-123");
    expect(requestMutation).toHaveBeenCalledWith(
      "settings.mcp.oauth_cancel",
      { flow_id: "flow-123" },
      20_000,
    );

    for (const use_proxy of ["true", "false"] as const) {
      resetMocks();
      await runMcpPresetAction(mutationTransport, "enable", "notion", { use_proxy });
      expect(requestMutation, `enable use_proxy=${use_proxy}`)
        .toHaveBeenLastCalledWith("settings.mcp.enable", { name: "notion", use_proxy }, 20_000);
      await startMcpOAuth(mutationTransport, "notion", false, { use_proxy });
      expect(requestMutation, `oauth_start use_proxy=${use_proxy}`)
        .toHaveBeenLastCalledWith("settings.mcp.oauth_start", { name: "notion", use_proxy }, 30_000);
      await runMcpPresetAction(mutationTransport, "proxy", "notion", { use_proxy });
      expect(requestMutation, `proxy use_proxy=${use_proxy}`)
        .toHaveBeenLastCalledWith("settings.mcp.proxy", { name: "notion", use_proxy }, 20_000);
      const custom = { name: "docs", transport: "sse", url: "https://example.com/sse", use_proxy };
      await saveCustomMcpServer(mutationTransport, custom);
      expect(requestMutation, `custom use_proxy=${use_proxy}`)
        .toHaveBeenLastCalledWith("settings.mcp.custom", custom, 20_000);
    }
  });

  it("serializes custom MCP, mcp.json import, and tool allowlist actions", async () => {
    const custom = {
      name: "docs",
      transport: "stdio",
      command: "npx",
      args: '["-y","docs-mcp"]',
      env: '{"API_KEY":"secret"}',
    };
    await saveCustomMcpServer(mutationTransport, custom);
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.mcp.custom",
      custom,
      20_000,
    );

    const oauthCustom = {
      name: "company-mcp",
      transport: "streamableHttp",
      url: "https://mcp.example.com/mcp",
      auth: "oauth",
    };
    await saveCustomMcpServer(mutationTransport, oauthCustom);
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.mcp.custom",
      oauthCustom,
      20_000,
    );

    await importMcpConfig(
      mutationTransport,
      '{"mcpServers":{"docs":{"command":"npx"}}}',
    );
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.mcp.import",
      { config: '{"mcpServers":{"docs":{"command":"npx"}}}' },
      20_000,
    );

    await updateMcpServerTools(mutationTransport, "docs", ["search", "fetch"]);
    expect(requestMutation).toHaveBeenLastCalledWith(
      "settings.mcp.tools",
      { name: "docs", enabled_tools: ["search", "fetch"] },
      20_000,
    );
  });

  it("maps saved sessions with optional project lock and model options", async () => {
    for (const projectLocked of [true, undefined] as const) {
      resetMocks();
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          sessions: [
            {
              key: "websocket:chat-1",
              created_at: "2026-05-01T10:00:00",
              updated_at: "2026-05-01T10:01:00",
              title: "优化 WebUI 标题",
              project_locked: projectLocked,
              model_preset: "fast",
              model_options: projectLocked ? { reasoning_effort: "high", codex_fast_mode: false } : undefined,
              run_started_at: 1_700_000_000,
              handle: {
                id: "handle_0123456789abcdef0123456789abcdef",
                name: "mira-0123456789",
              },
            },
          ],
        }),
      } as Response);

      await expect(listSessions("tok"), `project_locked=${String(projectLocked)}`).resolves.toMatchObject([
        {
          key: "websocket:chat-1",
          title: "优化 WebUI 标题",
          projectLocked: true,
          preview: "",
          modelPreset: "fast",
          modelOptions: projectLocked ? { reasoning_effort: "high", codex_fast_mode: false }
            : { reasoning_effort: null, codex_fast_mode: null },
          runStartedAt: 1_700_000_000,
          handle: {
            id: "handle_0123456789abcdef0123456789abcdef",
            name: "mira-0123456789",
          },
        },
      ]);
    }
  });

  it("maps slash command metadata from the commands endpoint", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        commands: [
          {
            command: "/stop",
            title: "Stop current task",
            description: "Cancel the active task.",
            icon: "square",
            lifecycle: "stop_active_turn",
            accepts_args: false,
          },
          {
            command: "/restart",
            title: "Restart nanobot",
            description: "Restart the bot process.",
            icon: "rotate-cw",
            lifecycle: "side_channel",
            accepts_args: false,
          },
          {
            command: "/inspect",
            title: "Inspect session",
            description: "Inspect a session.",
            icon: "history",
            arg_hint: "[n]",
            lifecycle: "side_channel",
            accepts_args: true,
          },
          {
            command: "/legacy",
            title: "Legacy row",
            description: "Old metadata should not be guessed.",
            icon: "circle-help",
          },
        ],
      }),
    } as Response);

    await expect(listSlashCommands("tok")).resolves.toEqual([
      {
        command: "/stop",
        title: "Stop current task",
        description: "Cancel the active task.",
        icon: "square",
        argHint: "",
        lifecycle: "stop_active_turn",
        acceptsArgs: false,
      },
      {
        command: "/restart",
        title: "Restart nanobot",
        description: "Restart the bot process.",
        icon: "rotate-cw",
        argHint: "",
        lifecycle: "side_channel",
        acceptsArgs: false,
      },
      {
        command: "/inspect",
        title: "Inspect session",
        description: "Inspect a session.",
        icon: "history",
        argHint: "[n]",
        lifecycle: "side_channel",
        acceptsArgs: true,
      },
    ]);
    expect(fetch).toHaveBeenCalledWith(
      "/api/commands",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
      }),
    );
  });

  it("parses promoted subagent parent provenance in listSessions and runs subagent endpoints", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        sessions: [
          {
            key: "websocket:task-1",
            created_at: "2026-12-13T10:00:00",
            updated_at: "2026-12-13T10:01:00",
            title: "Audit config",
            preview: "Verified",
            parent_session_key: "websocket:parent-1",
            parent_handle: "main",
            handle: { id: "handle_0123456789abcdef0123456789abcdef", name: "audit" },
          },
        ],
      }),
    } as Response);
    const sessions = await listSessions("tok");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      key: "websocket:task-1",
      chatId: "task-1",
      parentSessionKey: "websocket:parent-1",
      parentHandle: "main",
    });

    const taskSnapshot = {
      task_id: "task-1",
      session_key: "websocket:task-1",
      parent_session_key: "websocket:parent-1",
      title: "Audit config",
      task_description: "Inspect",
      model_preset: "fast",
      state: "running",
      promoted: false,
      revision: 1,
      origin_turn_id: null,
      origin_message_id: null,
      created_at: 1,
      completed_at: null,
      elapsed_seconds: 1,
      result: null,
      stop_reason: null,
      error: null,
    };
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ tasks: [taskSnapshot] }),
    } as Response);
    const listed = await fetchSubagentTasks("tok", "websocket:parent-1");
    expect(listed.tasks).toEqual([taskSnapshot]);

    const promotedSnapshot = { ...taskSnapshot, promoted: true, revision: 2 };
    requestMutation.mockResolvedValueOnce({
      chat_id: "task-1",
      session_key: "websocket:task-1",
      parent_session_key: "websocket:parent-1",
      task: promotedSnapshot,
    });
    const promoted = await promoteSubagentTask(mutationTransport, "websocket:parent-1", "task-1");
    expect(requestMutation).toHaveBeenCalledWith(
      "subagent.promote",
      { session_key: "websocket:parent-1", task_id: "task-1" },
      20_000,
    );
    expect(promoted).toEqual({
      chat_id: "task-1",
      session_key: "websocket:task-1",
      parent_session_key: "websocket:parent-1",
      task: promotedSnapshot,
    });

    const cancelledSnapshot = { ...taskSnapshot, state: "cancelled", revision: 3 };
    requestMutation.mockResolvedValueOnce({ task: cancelledSnapshot });
    const cancelled = await cancelSubagentTask(mutationTransport, "websocket:parent-1", "task-1");
    expect(requestMutation).toHaveBeenCalledWith(
      "subagent.cancel",
      { session_key: "websocket:parent-1", task_id: "task-1" },
      20_000,
    );
    expect(cancelled).toEqual(cancelledSnapshot);
  });
});

describe("context graph response dictionaries", () => {
  const graph = { nodes: [{ path: "/guide.md", name: "guide.md", tokens: 10, state: "loaded" }], edges: [] };
  const request = (id: string, fields: Record<string, unknown>) => ({
    event: "model_request", chat_id: "chat", request_id: id, run_id: "run", sequence: 2,
    phase: "completed", ...fields,
  });
  const payload = (events: unknown[], fields: Record<string, unknown> = {}) => ({ schemaVersion: 3, projection: "events", events, ...fields });

  it("resolves dictionary graphs, growing timelines, and inline graphs into shared domain objects", () => {
    const repeated = parseWebuiThreadPayload(payload([
      request("one", { context_graph_ref: "0", request_usage: { context_tokens: 20 } }),
      request("two", { context_graph_ref: "0", request_usage: null }),
      { event: "context_compaction", chat_id: "chat", compaction_id: "compact", phase: "succeeded",
        context_snapshot: { graph_ref: "0", estimated_tokens: 10, context_window_tokens: 100 } },
    ], { context_graphs: { "0": { nodes: [0], edges: [] } }, context_graph_nodes: graph.nodes, context_graph_edges: graph.edges }));
    const repeatedRequests = repeated.events.filter((event) => event.event === "model_request");
    expect(repeatedRequests[0].context_graph).toBe(repeatedRequests[1].context_graph);
    expect(repeatedRequests[0].context_graph).toEqual(graph);
    expect(repeatedRequests[1].request_usage).toBeNull();
    expect(repeated.events[2]).toMatchObject({ context_snapshot: { graph } });

    const nodes = Array.from({ length: 300 }, (_, index) => ({ path: `/${index}.md`, name: `${index}.md`, tokens: 10, state: "loaded" }));
    const edges = nodes.slice(1).map((node, index) => ({ source: nodes[index].path, target: node.path }));
    const descriptors = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [String(index), {
      nodes: Array.from({ length: 251 + index }, (_, n) => n),
      edges: Array.from({ length: 250 + index }, (_, n) => n),
    }]));
    const timeline = parseWebuiThreadPayload(payload(Array.from({ length: 50 }, (_, index) => request(String(index), { context_graph_ref: String(index) })), {
      context_graphs: descriptors, context_graph_nodes: nodes, context_graph_edges: edges,
    }));
    const timelineRequests = timeline.events.filter((event) => event.event === "model_request");
    for (let index = 0; index < timelineRequests.length; index += 1) {
      expect(timelineRequests[index].context_graph?.nodes).toEqual(nodes.slice(0, 251 + index));
      expect(timelineRequests[index].context_graph?.edges).toEqual(edges.slice(0, 250 + index));
    }
    expect(timelineRequests[0].context_graph).not.toBe(timelineRequests[1].context_graph);
    expect(timelineRequests[0].context_graph?.nodes[0]).toBe(timelineRequests[49].context_graph?.nodes[0]);
    expect(timelineRequests[0].context_graph?.edges[0]).toBe(timelineRequests[49].context_graph?.edges[0]);

    const inline = parseWebuiThreadPayload(payload([request("one", { context_graph: graph })]));
    expect(inline.events[0]).toMatchObject({ context_graph: graph });
  });

  it("rejects unknown references and invalid dictionary entries", () => {
    expect(() => parseWebuiThreadPayload(payload([request("one", { context_graph_ref: "missing" })], { context_graphs: {}, context_graph_nodes: [], context_graph_edges: [] }))).toThrow("Unknown context graph reference");
    expect(() => parseWebuiThreadPayload(payload([], { context_graphs: { "0": { nodes: [], edges: [0] } }, context_graph_nodes: [], context_graph_edges: [{ source: "missing", target: "missing" }] }))).toThrow("Invalid context graph entity table");
  });
});
