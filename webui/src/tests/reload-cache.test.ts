import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { gatewayScope, ReloadCache, readReloadSessions } from "@/lib/reload-cache";
import { parseWebuiThreadPayload } from "@/lib/api";
import { WebuiThreadCache } from "@/lib/webui-thread-cache";
import { canonicalThreadPayload } from "./thread-test-payload";
import { MemoryLruCache } from "@/lib/memory-lru-cache";
import { DEFAULT_LOCAL_PREFS, LOCAL_PREFS_STORAGE_KEY, readLocalPreferences, writeLocalPreferences } from "@/lib/local-preferences";
import { getToolsCatalog, invalidateToolsCatalog, TOOLS_CATALOG_TTL_MS } from "@/lib/tools-catalog-cache";
import type { CliAppsPayload, McpPresetsPayload, WorkspaceDirectoriesPayload, CliAppInfo, ChatSummary } from "@/lib/types";
import { createWorkspaceDirectoryCache } from "@/lib/workspace-directory-cache";
import { COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS, ComposerDraftStore, clearStoredComposerDrafts, type ComposerDraft } from "@/lib/composer-draft";
import { splitCapabilityMentionSegments } from "@/components/CliAppMentionText";
import { composerCompositionSegments, composerMentionLabel, composerMentionText, editComposerMentionText, mentionTextOffset } from "@/lib/composer-mention-text";
import { buildSessionIntelligence, classifyCleanupReason, formatCompactRelativeTime, formatElapsedDuration } from "@/lib/session-intelligence";

describe("reload-cache", () => {
  afterEach(() => { sessionStorage.clear(); vi.restoreAllMocks(); });

  const scope = gatewayScope("ws://localhost:8765/");
  const threadKey = `nanobot.reload.v2.${encodeURIComponent(scope)}.thread`;

  const thread = canonicalThreadPayload({ schemaVersion: 3, revision: "rev-1", messages: [
    { id: "a", role: "assistant", content: "Saved answer", createdAt: 1 },
  ] })!;

  describe("tab reload cache", () => {
    it("restores authenticated replay into a fresh cache and retains it for another reload", () => {
      const original = new ReloadCache(gatewayScope("ws://localhost:8765/?token=old"));
      const first = new WebuiThreadCache(original);
      first.set("websocket:a", thread);
      original.retire();
      const renewed = new ReloadCache(gatewayScope("ws://localhost:8765/?token=renewed"));
      expect(new WebuiThreadCache(renewed).get("websocket:a")).toEqual(thread);
      first.set("websocket:a", { ...thread, revision: "stale" });
      first.clear();
      expect(new WebuiThreadCache(renewed).get("websocket:a")).toEqual(thread);
      expect(new WebuiThreadCache(renewed).get("websocket:b")).toBeUndefined();
      expect(Object.keys(sessionStorage)).toEqual([threadKey]);
    });

    it.each(["inline", "references"])("restores all 50 growing graph frames from compact tab storage (%s)", (format) => {
      const reload = new ReloadCache(scope);
      const nodes = Array.from({ length: 300 }, (_, index) => ({
        path: `/workspace/${index}.md`, name: `${index}.md`, tokens: 256, state: "loaded",
      }));
      const edges = nodes.flatMap((node, source) => [1, 2, 3].flatMap((offset) => source + offset < nodes.length
        ? [{ source: node.path, target: nodes[source + offset].path }] : []));
      const graphs = Array.from({ length: 50 }, (_, index) => {
        const count = 251 + index;
        const paths = new Set(nodes.slice(0, count).map((node) => node.path));
        return { nodes: nodes.slice(0, count), edges: edges.filter((edge) => paths.has(edge.source) && paths.has(edge.target)) };
      });
      const table = Object.fromEntries(graphs.map((graph, index) => [String(index), {
        nodes: graph.nodes.map((node) => nodes.indexOf(node)), edges: graph.edges.map((edge) => edges.indexOf(edge)),
      }]));
      const events = graphs.map((graph, index) => ({
        event: "model_request", chat_id: "growing", request_id: String(index), run_id: "run", sequence: index + 1,
        phase: "completed", request_usage: { context_tokens: 10000 + index },
        ...(format === "inline" ? { context_graph: structuredClone(graph) } : { context_graph_ref: String(index) }),
      }));
      const body = parseWebuiThreadPayload({ schemaVersion: 3, sessionKey: "websocket:growing", revision: "growing-50",
        projection: "events", active_turn_id: null, page: { before_cursor: "older", has_more_before: true },
        events: [{ event: "context_compaction", chat_id: "growing", compaction_id: "checkpoint", phase: "succeeded",
          ...(format === "inline" ? { context_graph: structuredClone(graphs[0]) } : { context_graph_ref: "0" }),
          context_snapshot: { estimated_tokens: 100, context_window_tokens: 100000,
            ...(format === "inline" ? { graph: structuredClone(graphs[0]) } : { graph_ref: "0" }) } }, ...events],
        ...(format === "references" ? { context_graphs: table, context_graph_nodes: nodes, context_graph_edges: edges } : {}),
      });
      const cache = new WebuiThreadCache(reload);
      cache.set("websocket:growing", body);
      expect(cache.get("websocket:growing")).toBe(body);
      const raw = sessionStorage.getItem(threadKey);
      expect(raw).not.toBeNull();
      expect(raw!.length).toBeLessThanOrEqual(512 * 1024);
      const restored = new WebuiThreadCache(reload).get("websocket:growing");
      expect(restored).toEqual(body);
      expect(restored).not.toHaveProperty("context_graphs");
      expect(restored).not.toHaveProperty("context_graph_nodes");
      expect(restored).not.toHaveProperty("context_graph_edges");
      const frames = restored!.events.filter((event) => event.event === "model_request");
      expect(frames).toHaveLength(50);
      for (let index = 0; index < frames.length; index += 1) {
        expect(frames[index].context_graph).toEqual(graphs[index]);
        expect(frames[index].request_usage?.context_tokens).toBe(10000 + index);
      }
      expect(frames[0].context_graph?.nodes[0]).toBe(frames[49].context_graph?.nodes[0]);
      expect(frames[0].context_graph?.edges[0]).toBe(frames[49].context_graph?.edges[0]);
    });

    it("does not restore another gateway's data or data after logout", () => {
      const local = new ReloadCache(scope);
      const remote = new ReloadCache(gatewayScope("ws://localhost:8888/remote-session/secret", "gateway-b"));
      new WebuiThreadCache(local).set("websocket:a", thread);
      expect(new WebuiThreadCache(remote).get("websocket:a")).toBeUndefined();
      new WebuiThreadCache(remote).set("websocket:a", { ...thread, revision: "remote" });
      local.retire(true);
      expect(new WebuiThreadCache(new ReloadCache(scope)).get("websocket:a")).toBeUndefined();
      const rotated = new ReloadCache(gatewayScope("ws://localhost:8888/remote-session/new", "gateway-b"));
      expect(new WebuiThreadCache(rotated).get("websocket:a")?.revision).toBe("remote");
      expect(Object.keys(sessionStorage).join()).not.toContain("secret");
    });

    it("removes deleted sessions and ignores malformed replay", () => {
      const reload = new ReloadCache(scope);
      const cache = new WebuiThreadCache(reload);
      cache.set("websocket:a", thread);
      cache.delete("websocket:a");
      expect(new WebuiThreadCache(reload).get("websocket:a")).toBeUndefined();
      reload.write("thread", { key: "websocket:a", body: { projection: "events", events: [{}] } });
      expect(new WebuiThreadCache(reload).get("websocket:a")).toBeUndefined();
    });

    it("keeps memory caching working when storage fails", () => {
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
      const cache = new WebuiThreadCache(new ReloadCache(scope));
      cache.set("websocket:a", thread);
      expect(cache.get("websocket:a")).toEqual(thread);
    });

    it("does not persist oversized replay and validates session summaries", () => {
      const reload = new ReloadCache(scope);
      reload.write("thread", { key: "large", body: "x".repeat(600_000) });
      expect(sessionStorage.getItem(threadKey)).toBeNull();
      reload.write("activeSessions", [{ key: "bad" }, {
        key: "websocket:a", channel: "websocket", chatId: "a", preview: "Answer", title: "Topic",
      }]);
      expect(readReloadSessions(reload)).toEqual([{
        key: "websocket:a", channel: "websocket", chatId: "a", preview: "Answer", title: "Topic",
        createdAt: null, updatedAt: null,
      }]);
    });
  });
});

describe("memory-lru-cache", () => {
  it.each([
    { collection: "Map keys", small: new Map([["turn", "source"]]), large: new Map([["x".repeat(64), "source"]]) },
    { collection: "Map values", small: new Map([["turn", "source"]]), large: new Map([["turn", "x".repeat(64)]]) },
    { collection: "Set members", small: new Set(["turn"]), large: new Set(["x".repeat(64)]) },
  ])("counts shared nested $collection once and re-estimates changed snapshots", ({ small, large }) => {
    const cache = new MemoryLruCache<{ members: typeof large }>(110, 2);
    const snapshot = { members: small, alias: small };
    cache.set("small", snapshot);
    expect(cache.get("small")).toBe(snapshot);

    cache.set("large", { members: large });
    expect(cache.get("large")).toBeUndefined();
    expect(cache.get("small")).toBe(snapshot);

    if (small instanceof Map) small.set("turn", "x".repeat(64));
    else small.add("x".repeat(64));
    cache.set("small", snapshot);
    expect(cache.get("small")).toBeUndefined();
  });
});

describe("local-preferences", () => {
  describe("local preferences", () => {
    beforeEach(() => localStorage.clear());

    it("enables brand logos by default, migrates the legacy default, and preserves explicit opt-outs", () => {
      expect(DEFAULT_LOCAL_PREFS.brandLogos).toBe(true);
      expect(readLocalPreferences().brandLogos).toBe(true);

      localStorage.setItem(
        LOCAL_PREFS_STORAGE_KEY,
        JSON.stringify({ brandLogos: false }),
      );
      expect(readLocalPreferences().brandLogos).toBe(true);

      localStorage.clear();
      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, brandLogos: false });
      expect(readLocalPreferences().brandLogos).toBe(false);
    });

    it("keeps the default style for older or unknown preferences and remembers built-in styles", () => {
      for (const themeStyle of [undefined, "unknown", null]) {
        localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({ themeStyle }));
        expect(readLocalPreferences().themeStyle).toBe("default");
      }
      for (const themeStyle of ["paper", "sunset", "custom", "plain"] as const) {
        writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, themeStyle });
        expect(readLocalPreferences().themeStyle).toBe(themeStyle);
      }
    });

    it("validates reading text sizes, round-trips custom sizes, and normalizes persisted bounds", () => {
      for (const readingTextSize of [undefined, "obsolete", 24]) {
        localStorage.clear();
        localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({
          schemaVersion: 1,
          readingTextSize,
          activityMode: "expanded",
          codeWrap: false,
          brandLogos: false,
          notificationSound: true,
          fileEditDisplayMode: "diff",
        }));
        expect(readLocalPreferences(), `readingTextSize=${String(readingTextSize)}`).toEqual({
          ...DEFAULT_LOCAL_PREFS,
          readingTextSize: "standard",
          activityMode: "expanded",
          codeWrap: false,
          brandLogos: false,
          notificationSound: true,
          fileEditDisplayMode: "diff",
        });
      }

      localStorage.clear();
      const preferences = {
        ...DEFAULT_LOCAL_PREFS,
        readingTextSize: "custom" as const,
        customReadingTextSize: 24,
        notificationSound: true,
        codeWrap: false,
      };
      writeLocalPreferences(preferences);
      expect(readLocalPreferences()).toEqual(preferences);

      const customSizeCases: [unknown, number][] = [[40, 28], [8, 14], [19.6, 20], ["22", 18], [null, 18]];
      for (const [stored, expected] of customSizeCases) {
        localStorage.clear();
        localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({
          schemaVersion: 1, readingTextSize: "custom", customReadingTextSize: stored, codeWrap: false,
        }));
        expect(readLocalPreferences(), `stored=${JSON.stringify(stored)}`).toMatchObject({
          readingTextSize: "custom", customReadingTextSize: expected, codeWrap: false,
        });
      }
    });

    it("keeps browser notifications and reply previews opt-in and ignores non-boolean values", () => {
      expect(DEFAULT_LOCAL_PREFS.browserNotifications).toBe(false);
      expect(readLocalPreferences().browserNotifications).toBe(false);
      expect(readLocalPreferences().notificationReplyPreview).toBe(false);

      localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({ schemaVersion: 1, browserNotifications: true }));
      expect(readLocalPreferences()).toMatchObject({ browserNotifications: true, notificationReplyPreview: false });

      localStorage.clear();
      localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({ notificationReplyPreview: "true" }));
      expect(readLocalPreferences().notificationReplyPreview).toBe(false);

      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, notificationReplyPreview: true });
      expect(readLocalPreferences()).toMatchObject({ browserNotifications: false, notificationReplyPreview: true });

      localStorage.clear();
      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, browserNotifications: true });
      expect(readLocalPreferences().browserNotifications).toBe(true);
    });

    it("validates streaming text modes and falls back to letter for unknown values", () => {
      expect(DEFAULT_LOCAL_PREFS.streamingTextMode).toBe("letter");
      expect(readLocalPreferences().streamingTextMode).toBe("letter");

      for (const mode of ["letter", "word", "phrase"] as const) {
        localStorage.clear();
        writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, streamingTextMode: mode });
        expect(readLocalPreferences().streamingTextMode).toBe(mode);
      }

      for (const invalid of [undefined, "off", "decode", "rise", 42, null]) {
        localStorage.clear();
        localStorage.setItem(
          LOCAL_PREFS_STORAGE_KEY,
          JSON.stringify({ schemaVersion: 1, streamingTextMode: invalid }),
        );
        expect(readLocalPreferences().streamingTextMode).toBe("letter");
      }
    });
  });
});

describe("tools-catalog-cache", () => {
  const cli: CliAppsPayload = { apps: [], installed_count: 0 };
  const mcp: McpPresetsPayload = { presets: [], installed_count: 0 };
  const response = (payload: unknown) => new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(res => { resolve = res; });
    return { promise, resolve };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("tools catalog cache", () => {
    it("isolates host clients and changed credentials, including late responses", async () => {
      const client = {};
      const old = getToolsCatalog(client, "old-token");
      const pending = deferred<Response>();
      vi.stubGlobal("fetch", vi.fn(() => pending.promise));
      const loading = old.loadCliApps();
      const next = getToolsCatalog(client, "new-token");
      const otherHost = getToolsCatalog({}, "old-token");
      pending.resolve(response(cli));
      await loading;
      expect(old.getSnapshot().cliApps).toEqual(cli);
      expect(next.getSnapshot().cliApps).toBeNull();
      expect(otherHost.getSnapshot().cliApps).toBeNull();
      expect(getToolsCatalog(client, "old-token").getSnapshot().cliApps).toBeNull();
      expect(vi.mocked(fetch).mock.calls[0][1]?.headers).toEqual({ Authorization: "Bearer old-token" });
    });

    it("deduplicates in-flight reads and does not overwrite mutation payloads with older GETs", async () => {
      const client = {};
      const cache = getToolsCatalog(client, "token");
      const cliRead = deferred<Response>();
      const mcpRead = deferred<Response>();
      const fetch = vi.fn((url: string) => url.endsWith("cli-apps") ? cliRead.promise : mcpRead.promise);
      vi.stubGlobal("fetch", fetch);
      const first = cache.loadCliApps();
      expect(cache.loadCliApps()).toBe(first);
      const second = cache.loadMcpPresets();
      const changedCli = { ...cli, installed_count: 1 };
      const changedMcp = { ...mcp, installed_count: 1 };
      cache.setCliApps(changedCli);
      cache.setMcpPresets(changedMcp);
      cliRead.resolve(response(cli));
      mcpRead.resolve(response(mcp));
      await Promise.all([first, second]);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(getToolsCatalog(client, "token").getSnapshot()).toMatchObject({ cliApps: changedCli, mcpPresets: changedMcp });
    });

    it("retains expired and invalidated data, but refreshes it rather than treating it as fresh", async () => {
      const client = {};
      const cache = getToolsCatalog(client, "token");
      cache.setCliApps(cli);
      cache.setMcpPresets(mcp);
      expect(cache.cliFresh()).toBe(true);
      expect(cache.mcpFresh()).toBe(true);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + TOOLS_CATALOG_TTL_MS);
      expect(cache.cliFresh()).toBe(false);
      expect(cache.mcpFresh()).toBe(false);
      cache.setCliApps(cli);
      cache.setMcpPresets(mcp);
      invalidateToolsCatalog(client);
      expect(cache.cliFresh()).toBe(false);
      expect(cache.mcpFresh()).toBe(false);
      expect(cache.getSnapshot()).toMatchObject({ cliApps: cli, mcpPresets: mcp });
      vi.stubGlobal("fetch", vi.fn(async (url: string) => response(url.endsWith("cli-apps") ? cli : mcp)));
      await Promise.all([cache.loadCliApps(), cache.loadMcpPresets()]);
      expect(cache.cliFresh()).toBe(true);
      expect(cache.mcpFresh()).toBe(true);
    });

    it("cools down failed background MCP reads only on the affected gateway", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
      const cache = getToolsCatalog({}, "token");
      await expect(cache.loadMcpPresets()).rejects.toThrow("offline");
      await cache.requestMcpPresets(false);
      expect(fetch).toHaveBeenCalledTimes(1);
      await expect(getToolsCatalog({}, "token").requestMcpPresets(false)).rejects.toThrow("offline");
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + TOOLS_CATALOG_TTL_MS);
      await expect(cache.requestMcpPresets(false)).rejects.toThrow("offline");
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it("does not surface an older GET failure after a mutation has succeeded", async () => {
      const cache = getToolsCatalog({}, "token");
      let reject!: (reason: Error) => void;
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((_, fail) => { reject = fail; })));
      const loading = cache.loadMcpPresets();
      cache.setMcpPresets(mcp);
      reject(new Error("old read failed"));
      await expect(loading).resolves.toBeUndefined();
      expect(cache.getSnapshot().mcpPresets).toEqual(mcp);
    });

    it("leaves failures retryable and preserves stale payloads on a refresh failure", async () => {
      const cache = getToolsCatalog({}, "token");
      vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(response(cli)).mockRejectedValueOnce(new Error("offline")));
      await expect(cache.loadCliApps()).rejects.toThrow("offline");
      expect(cache.getSnapshot().cliApps).toBeNull();
      expect(cache.cliFresh()).toBe(false);
      await cache.loadCliApps();
      cache.invalidate();
      await expect(cache.loadCliApps()).rejects.toThrow("offline");
      expect(cache.getSnapshot().cliApps).toEqual(cli);
      expect(cache.cliFresh()).toBe(false);
    });
  });
});

describe("workspace-directory-cache", () => {
  const directory: WorkspaceDirectoriesPayload = {
    path: "/srv/workspace", parent: "/srv", entries: [], truncated: false,
    host: "dev-server", platform: "Linux",
  };

  describe("workspace directory cache", () => {
    it("reuses revisited directories while separating filters and hidden-folder modes", async () => {
      const browse = vi.fn().mockResolvedValue(directory);
      const cache = createWorkspaceDirectoryCache(browse);
      await cache.load("/srv/workspace/", "", false, true);
      expect(cache.peek("/srv/workspace", "", false, true)).toBe(directory);
      await cache.load("/srv/workspace", "", false, true);
      expect(browse).toHaveBeenCalledTimes(1);
      await cache.load("/srv/workspace", "alpha", false, true);
      await cache.load("/srv/workspace", "", true, true);
      await cache.load("/srv/workspace", "", false, false);
      expect(browse).toHaveBeenCalledTimes(4);
    });

    it("evicts least recently used results and refreshes expired directory listings", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
      try {
        const browse = vi.fn().mockResolvedValue(directory);
        const cache = createWorkspaceDirectoryCache(browse);
        for (let i = 0; i < 64; i++) await cache.load(`/srv/${i}`, "", false);
        expect(cache.peek("/srv/0", "", false)).toBe(directory);
        await cache.load("/srv/64", "", false);
        expect(cache.peek("/srv/1", "", false)).toBeUndefined();
        expect(cache.peek("/srv/0", "", false)).toBe(directory);
        clock.mockReturnValue(31_001);
        expect(cache.peek("/srv/0", "", false)).toBeUndefined();
        await cache.load("/srv/0", "", false);
        expect(browse).toHaveBeenCalledTimes(66);
      } finally { clock.mockRestore(); }
    });

    it("shares simultaneous requests and lets failed requests be retried", async () => {
      let reject!: (reason: Error) => void;
      const browse = vi.fn().mockImplementationOnce(() => new Promise<WorkspaceDirectoriesPayload>((_resolve, fail) => { reject = fail; }))
        .mockResolvedValue(directory);
      const cache = createWorkspaceDirectoryCache(browse);
      const first = cache.load("/srv/workspace", "", false);
      expect(cache.load("/srv/workspace", "", false)).toBe(first);
      const failed = expect(first).rejects.toThrow("permission denied");
      reject(new Error("permission denied"));
      await failed;
      expect(cache.peek("/srv/workspace", "", false)).toBeUndefined();
      await expect(cache.load("/srv/workspace", "", false)).resolves.toBe(directory);
      expect(browse).toHaveBeenCalledTimes(2);
    });
  });
});

describe("composer-draft", () => {
  const key = "websocket:draft-storage-test";
  const storageKey = `nanobot.composer-draft.v1.${key}`;
  const draft: ComposerDraft = {
    text: "  Keep this draft\n继续编辑",
    quotedContext: "Quoted answer",
    sessionMentions: [{ name: "other", title: "Other topic", session_key: "websocket:other" }],
    attachments: [{ file: new File(["attachment"], "draft.txt", { type: "text/plain" }), id: "draft" }],
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearStoredComposerDrafts();
  });

  describe("composer draft storage", () => {
    it("restores drafts across stores, tracks identity on edits, and preserves mixed and v1 local attachment order", () => {
      const store = new ComposerDraftStore();
      store.set(key, draft, true);
      expect(store.get(key)).toBe(draft);
      expect(localStorage.getItem(storageKey)).toBeNull();
      store.flush();
      expect(new ComposerDraftStore().get(key, true)).toEqual({ ...draft, attachments: [] });
      expect(new ComposerDraftStore().get("websocket:other", true)).toBeUndefined();
      expect(JSON.parse(localStorage.getItem(storageKey)!).attachments).toEqual([]);

      store.set(key, { ...draft, attachments: [...draft.attachments], sessionMentions: [...draft.sessionMentions] }, true);
      expect(store.get(key)).toBe(draft);
      const edited = { ...draft, text: "edited draft" };
      store.set(key, edited, true);
      expect(store.get(key)).toBe(edited);
      const reverted = { ...draft };
      store.set(key, reverted, true);
      expect(store.get(key)).toBe(reverted);

      clearStoredComposerDrafts();
      const first = { path: "/project/first.png", name: "first.png", size: 8, mime: "image/png", kind: "image" as const, url: "" };
      const last = { ...first, path: "/project/last.png", name: "last.png" };
      const mixed = { ...draft, attachments: [first, draft.attachments[0], last] };
      const mixedStore = new ComposerDraftStore();
      mixedStore.set(key, mixed, true);
      mixedStore.set(key, { ...mixed, attachments: [...mixed.attachments] }, true);
      expect(mixedStore.get(key)).toBe(mixed);
      mixedStore.flush();
      expect(new ComposerDraftStore().get(key, true)?.attachments).toEqual([first, last]);
      const reordered = { ...mixed, attachments: [last, draft.attachments[0], first] };
      mixedStore.set(key, reordered, true);
      expect(mixedStore.get(key)).toBe(reordered);
      mixedStore.flush();
      expect(new ComposerDraftStore().get(key, true)?.attachments).toEqual([last, first]);

      clearStoredComposerDrafts();
      const local = { path: "/project/previous.png", name: "previous.png", size: 8, mime: "image/png", kind: "image", url: "" };
      localStorage.setItem(storageKey, JSON.stringify({ text: "previous draft", quotedContext: null, sessionMentions: [], localAttachments: [local] }));
      expect(new ComposerDraftStore().get(key, true)?.attachments).toEqual([local]);
    });

    it("isolates same-key drafts, including pending writes and sign-out, by host", () => {
      const a = new ComposerDraftStore(undefined, "ws://a/");
      const b = new ComposerDraftStore(undefined, "ws://b/");
      a.set(key, draft, true);
      a.flush();
      expect(b.get(key, true)).toBeUndefined();
      b.set(key, { ...draft, text: "second" }, true);
      a.set(key, { ...draft, text: "pending" }, true);
      clearStoredComposerDrafts("ws://a/");
      a.flush();
      b.flush();
      expect(new ComposerDraftStore(undefined, "ws://a/").get(key, true)).toBeUndefined();
      expect(new ComposerDraftStore(undefined, "ws://b/").get(key, true)?.text).toBe("second");
      clearStoredComposerDrafts("ws://b/");
    });

    it("enforces opt-in persistence, drops discarded text, deletes unloaded drafts, and clears only drafts on logout", () => {
      const optInStore = new ComposerDraftStore();
      optInStore.set(key, draft);
      expect(optInStore.get(key)).toBe(draft);
      optInStore.flush();
      expect(localStorage.getItem(storageKey)).toBeNull();
      const persistedStore = new ComposerDraftStore();
      persistedStore.set(key, draft, true);
      persistedStore.flush();
      expect(localStorage.getItem(storageKey)).not.toBeNull();
      expect(new ComposerDraftStore().get(key, false)).toBeUndefined();

      clearStoredComposerDrafts();
      const discardStore = new ComposerDraftStore();
      discardStore.set(key, draft, true);
      discardStore.flush();
      expect(localStorage.getItem(storageKey)).not.toBeNull();
      discardStore.set(key, { ...draft, text: "pending edit" }, true);
      discardStore.set(key, { ...draft, text: "", quotedContext: null, sessionMentions: [] }, true);
      expect(discardStore.get(key)?.attachments).toEqual(draft.attachments);
      expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
      discardStore.flush();
      expect(new ComposerDraftStore().get(key, true)).toBeUndefined();

      clearStoredComposerDrafts();
      const deleteStore = new ComposerDraftStore();
      deleteStore.set(key, draft, true);
      deleteStore.flush();
      expect(localStorage.getItem(storageKey)).not.toBeNull();
      new ComposerDraftStore().delete(key);
      expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
      deleteStore.set(key, draft, true);
      deleteStore.flush();
      deleteStore.set("new:chat", draft, true);
      localStorage.setItem("nanobot.test.other", "keep");
      clearStoredComposerDrafts();
      deleteStore.flush();
      expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
      expect(new ComposerDraftStore().get("new:chat", true)).toBeUndefined();
      expect(localStorage.getItem("nanobot.test.other")).toBe("keep");
      localStorage.removeItem("nanobot.test.other");
    });

    it("ignores malformed saved drafts, drops invalid mention records, and survives unavailable storage", () => {
      for (const raw of ["{", "null", '{"text":42}', '{"text":"draft","quotedContext":{},"sessionMentions":[]}']) {
        localStorage.setItem(storageKey, raw);
        expect(new ComposerDraftStore().get(key, true), raw).toBeUndefined();
      }

      localStorage.setItem(storageKey, JSON.stringify({
        ...draft, sessionMentions: [null, { name: 42 }, ...draft.sessionMentions],
      }));
      expect(new ComposerDraftStore().get(key, true)).toEqual({ ...draft, attachments: [] });

      clearStoredComposerDrafts();
      const store = new ComposerDraftStore();
      store.set(key, draft, true);
      store.flush();
      expect(new ComposerDraftStore().get(key, true)).toEqual({ ...draft, attachments: [] });
      vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
      const updated = { ...draft, text: "latest draft" };
      store.set(key, updated, true);
      store.flush();
      expect(store.get(key)).toBe(updated);
      expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
      vi.spyOn(localStorage, "getItem").mockImplementation(() => { throw new Error("disabled"); });
      expect(new ComposerDraftStore().get(key, true)).toBeUndefined();
    });

    it("coalesces rapid edits off the synchronous path, cancels pending timers on removal, and flushes on page lifecycle hide/unload", () => {
      vi.useFakeTimers();
      const setItem = vi.spyOn(localStorage, "setItem");
      const stringify = vi.spyOn(JSON, "stringify");
      const store = new ComposerDraftStore();

      let currentText = "";
      for (const ch of "coalesced draft typing") {
        currentText += ch;
        store.set(key, { ...draft, text: currentText }, true);
        expect(store.get(key)?.text).toBe(currentText);
      }
      expect(setItem).not.toHaveBeenCalled();
      expect(stringify).not.toHaveBeenCalled();

      vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS - 1);
      expect(setItem).not.toHaveBeenCalled();
      store.set(key, { ...draft, text: `${currentText}!` }, true);
      vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS - 1);
      expect(setItem).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(setItem).toHaveBeenCalledTimes(1);
      expect(stringify).toHaveBeenCalledTimes(1);
      expect(new ComposerDraftStore().get(key, true)?.text).toBe("coalesced draft typing!");

      setItem.mockClear();
      store.set(key, { ...draft, text: "unsent edit before discard" }, true);
      store.discard(key);
      expect(store.get(key)).toBeUndefined();
      expect(localStorage.getItem(storageKey)).toBeNull();
      vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS * 2);
      expect(setItem).not.toHaveBeenCalled();
      expect(localStorage.getItem(storageKey)).toBeNull();

      store.set(key, { ...draft, text: "unsent edit before delete" }, true);
      store.delete(key);
      expect(store.get(key)).toBeUndefined();
      expect(localStorage.getItem(storageKey)).toBeNull();
      vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS * 2);
      expect(setItem).not.toHaveBeenCalled();
      expect(localStorage.getItem(storageKey)).toBeNull();

      store.set(key, { ...draft, text: "saved before clear" }, true);
      store.flush();
      setItem.mockClear();
      store.set("new:chat", { ...draft, text: "pending before clear" }, true);
      store.clear();
      expect(store.size).toBe(0);
      expect(localStorage.getItem(storageKey)).toBeNull();
      expect(localStorage.getItem("nanobot.composer-draft.v1.new:chat")).toBeNull();
      vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS * 2);
      expect(setItem).not.toHaveBeenCalled();

      let visibility: DocumentVisibilityState = "visible";
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibility,
      });
      store.set(key, { ...draft, text: "flushed on hidden" }, true);
      document.dispatchEvent(new Event("visibilitychange"));
      expect(setItem).not.toHaveBeenCalled();
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(setItem).toHaveBeenCalledTimes(1);
      expect(new ComposerDraftStore().get(key, true)?.text).toBe("flushed on hidden");

      store.set(key, { ...draft, text: "flushed on pagehide" }, true);
      window.dispatchEvent(new Event("pagehide"));
      expect(setItem).toHaveBeenCalledTimes(2);
      expect(new ComposerDraftStore().get(key, true)?.text).toBe("flushed on pagehide");

      store.set(key, { ...draft, text: "flushed on beforeunload" }, true);
      window.dispatchEvent(new Event("beforeunload"));
      expect(setItem).toHaveBeenCalledTimes(3);
      expect(new ComposerDraftStore().get(key, true)?.text).toBe("flushed on beforeunload");
      Reflect.deleteProperty(document, "visibilityState");
    });
  });
});

describe("composer-mention-text", () => {
  const apps = [
    ["linear", "Linear"], ["drawio", "Draw.io"], ["drive", "Google Drive"],
    ["iterm2", "iTerm2"], ["gimp", "GIMP"], ["custom", "本地应用"],
    ["blank", "  "], ["first", "Same Name"], ["second", "Same Name"],
  ].map(([name, display_name]) => ({ name, display_name, installed: true }) as CliAppInfo);
  const project = (raw: string) => composerMentionText(splitCapabilityMentionSegments(raw, apps));

  describe("composer mention display text", () => {
    it("preserves mention identities during IME composition, cancellation, and duplicate display names", () => {
      const text = project("@drive next");
      expect(editComposerMentionText(text, text.display, 4, { start: 4, end: 4 }).value)
        .toBe("@drive next");
      expect(editComposerMentionText(text, text.display, 13, { start: 0, end: 13 }).value)
        .toBe("@drive next");

      const original = splitCapabilityMentionSegments("@linear @drive", apps);
      const compositionCases: Array<[string, number, number, string[]]> = [
        ["n @Linear @Google Drive", 0, 0, ["linear", "drive"]],
        ["@Linear n @Google Drive", 8, 8, ["linear", "drive"]],
        ["@Linear @Google Drive n", 21, 21, ["linear", "drive"]],
        ["@Lin中ear @Google Drive", 4, 4, ["drive"]],
        ["中 @Google Drive", 0, 7, ["drive"]],
      ];
      for (const [display, start, end, names] of compositionCases) {
        const segments = composerCompositionSegments(original, display, { start, end });
        expect(segments.map(composerMentionLabel).join(""), display).toBe(display);
        expect(segments.flatMap((segment) => (segment.kind === "cli" ? [segment.app.name] : [])), display).toEqual(names);
      }

      const dupOriginal = splitCapabilityMentionSegments("@first @second", apps);
      const dupSegments = composerCompositionSegments(dupOriginal, "中 @Same Name", { start: 0, end: 10 });
      expect(dupSegments.map(composerMentionLabel).join("")).toBe("中 @Same Name");
      expect(dupSegments.flatMap((segment) => (segment.kind === "cli" ? [segment.app.name] : []))).toEqual(["second"]);
      expect(composerCompositionSegments(dupOriginal, "@Same Name @Same Name")).toBe(dupOriginal);
    });

    it("formats brand spelling, logo gaps, and maps offsets cleanly across mentions and text", () => {
      const app = { ...apps[0], logo_url: "https://example.invalid/linear.svg" };
      const logoText = composerMentionText(splitCapabilityMentionSegments("@linear next", [app]));
      expect(logoText.display).toBe("@\u00a0Linear next");
      expect(logoText.raw).toBe("@linear next");
      expect(mentionTextOffset(logoText, 8, "toRaw")).toBe(7);
      expect(mentionTextOffset(logoText, 7, "toDisplay")).toBe(8);
      expect(editComposerMentionText(logoText, "@\u00a0Linear! next", 9, { start: 8, end: 8 }))
        .toEqual({ value: "@linear! next", cursor: 8, anchors: [] });

      const raw = "@linear @drawio @drive @iterm2 @gimp @custom @blank @unknown";
      const branded = project(raw);
      expect(branded.raw).toBe(raw);
      expect(branded.display).toBe("@Linear @Draw.io @Google Drive @iTerm2 @GIMP @本地应用 @blank @unknown");

      const mapped = project("请用 @drive 和 @drawio 处理\n文件");
      for (let pos = 0; pos <= mapped.raw.length; pos++) {
        if (mapped.mentions.some((mention) => pos > mention.start && pos < mention.end)) continue;
        expect(mentionTextOffset(mapped, mentionTextOffset(mapped, pos, "toDisplay"), "toRaw"), `offset ${pos}`).toBe(pos);
      }
    });

    it("edits display text and selected mentions without rewriting untouched mentions", () => {
      const editCases: Array<[string, string, number, string]> = [
        ["@drive", "@Google Drive hello", 19, "@drive hello"],
        ["@drive done", "@Google Drive !done", 15, "@drive !done"],
        ["@drive @drawio", "@Google Drive  @Draw.io", 14, "@drive  @drawio"],
        ["@drive done", "@Google Driv done", 12, " done"],
        ["@drive done", "@oogle Drive done", 1, " done"],
        ["@drive done", "@Google XDrive done", 9, "X done"],
        ["@drive @drawio", "@Google Drive\n@Draw.io", 14, "@drive\n@drawio"],
        ["@first @second", "@Same Name @Same Name!", 21, "@first @second!"],
      ];
      for (const [raw, display, caret, expected] of editCases) {
        expect(editComposerMentionText(project(raw), display, caret).value, `${raw} -> ${display}`).toBe(expected);
      }

      expect(editComposerMentionText(project("@drive"), "@linear", 7, { start: 0, end: 13 }))
        .toEqual({ value: "@linear", cursor: 7, anchors: [] });
    });
  });
});

describe("session-intelligence", () => {
  const NOW = Date.parse("2026-11-23T12:00:00Z");
  const minsAgo = (mins: number) => new Date(NOW - mins * 60_000).toISOString();

  function makeSession(overrides: Partial<ChatSummary> & { key: string }): ChatSummary {
    const chatId = overrides.key.split(":")[1] ?? overrides.key;
    return {
      channel: "websocket",
      chatId,
      createdAt: minsAgo(60),
      updatedAt: minsAgo(10),
      title: chatId,
      preview: "",
      projectLocked: true,
      ...overrides,
    };
  }

  describe("session-intelligence", () => {
    it("classifies stale and quick one-off sessions while protecting running, pinned, and automated sessions", () => {
      const stale = classifyCleanupReason({
        archived: false,
        pinned: false,
        attention: "idle",
        automationCount: 0,
        projectLocked: true,
        createdMs: NOW - 10 * 86_400_000,
        updatedMs: NOW - 8 * 86_400_000,
        nowMs: NOW,
      });
      expect(stale).toBe("stale");

      const quick = classifyCleanupReason({
        archived: false,
        pinned: false,
        attention: "idle",
        automationCount: 0,
        projectLocked: true,
        createdMs: NOW - 30 * 3_600_000,
        updatedMs: NOW - 30 * 3_600_000 + 2 * 60_000,
        nowMs: NOW,
      });
      expect(quick).toBe("quick_chat");

      const protectedByAutomation = classifyCleanupReason({
        archived: false,
        pinned: false,
        attention: "idle",
        automationCount: 1,
        projectLocked: true,
        createdMs: NOW - 15 * 86_400_000,
        updatedMs: NOW - 12 * 86_400_000,
        nowMs: NOW,
      });
      expect(protectedByAutomation).toBeNull();

      const protectedByPin = classifyCleanupReason({
        archived: false,
        pinned: true,
        attention: "idle",
        automationCount: 0,
        projectLocked: true,
        createdMs: NOW - 15 * 86_400_000,
        updatedMs: NOW - 12 * 86_400_000,
        nowMs: NOW,
      });
      expect(protectedByPin).toBeNull();
    });

    it("requires a known zero count and a full seven days for stale selection", () => {
      const params = {
        archived: false, pinned: false, attention: "idle" as const, automationCount: 0,
        createdMs: NOW - 9 * 86_400_000, updatedMs: NOW - 7 * 86_400_000, nowMs: NOW,
      };
      expect(classifyCleanupReason({ ...params, automationCount: null })).toBeNull();
      expect(classifyCleanupReason({ ...params, updatedMs: params.updatedMs + 1 })).toBeNull();
      expect(classifyCleanupReason(params)).toBe("stale");
    });

    it("rolls up cross-project live status and keeps workbench panes in their native projects", () => {
      const sessions: ChatSummary[] = [
        makeSession({
          key: "websocket:alpha-run",
          title: "Alpha running task",
          runStartedAt: (NOW - 125_000) / 1000,
          workspaceScope: { project_path: "/code/alpha", project_name: "alpha", access_mode: "restricted" },
        }),
        makeSession({
          key: "websocket:beta-wait",
          title: "Beta waiting approval",
          workspaceScope: { project_path: "/code/beta", project_name: "beta", access_mode: "restricted" },
        }),
        makeSession({
          key: "websocket:beta-stale",
          title: "Old Beta lookup",
          createdAt: minsAgo(15_000),
          updatedAt: minsAgo(14_998),
          workspaceScope: { project_path: "/code/beta", project_name: "beta", access_mode: "restricted" },
        }),
        makeSession({
          key: "websocket:beta-auto",
          title: "Nightly Beta cron",
          createdAt: minsAgo(20_000),
          updatedAt: minsAgo(16_000),
          workspaceScope: { project_path: "/code/beta", project_name: "beta", access_mode: "restricted" },
        }),
        makeSession({
          key: "websocket:done-item",
          title: "Wrapped up task",
          workspaceScope: { project_path: "/code/alpha", project_name: "alpha", access_mode: "restricted" },
        }),
      ];

      const snapshot = buildSessionIntelligence(sessions, {
        pinnedKeys: [],
        archivedKeys: ["websocket:done-item"],
        runningChatIds: ["alpha-run"],
        updatedChatIds: [],
        recoveryChatIds: ["beta-wait"],
        titleOverrides: {},
        projectNameOverrides: {},
        automationCountsByKey: new Map([["websocket:beta-auto", 1]]),
        paneGroups: {
          "tab:cross": {
            tabKey: "tab:cross",
            title: "Cross-project debug",
            visible: true,
            panes: [{ key: "websocket:alpha-run" }, { key: "websocket:beta-wait" }],
          },
        },
        activeKey: null,
        defaultWorkspacePath: "/workspace",
        generalLabel: "General", channelLabel: platform => platform,
        fallbackTitle: "New chat",
        nowMs: NOW,
      });

      expect(snapshot.attention.map((item) => item.session.key)).toEqual([
        "websocket:beta-wait",
        "websocket:alpha-run",
      ]);

      const alpha = snapshot.projects.find((p) => p.project.name === "alpha")!;
      const beta = snapshot.projects.find((p) => p.project.name === "beta")!;
      expect(alpha.openSessions.map((s) => s.session.key)).toEqual(["websocket:alpha-run"]);
      expect(alpha.runningCount).toBe(1);
      expect(alpha.archivedSessionCount).toBe(1);
      expect(snapshot.archived.map((s) => s.session.key)).toEqual(["websocket:done-item"]);
      expect(beta.openSessions.map((s) => s.session.key)).toContain("websocket:beta-wait");
      expect(beta.recoveryCount).toBe(1);

      expect(snapshot.cleanupCandidates.map((s) => s.session.key)).toEqual(["websocket:beta-stale"]);

      expect(snapshot.workbenchGroups).toHaveLength(1);
      expect(snapshot.workbenchGroups[0].panes.map((p) => p.project.name)).toEqual(["alpha", "beta"]);
    });

    it("formats elapsed durations and compact relative timestamps cleanly", () => {
      expect(formatElapsedDuration((NOW - 45_000) / 1000, NOW)).toBe("45s");
      expect(formatElapsedDuration((NOW - 185_000) / 1000, NOW)).toBe("3m 05s");
      expect(formatElapsedDuration((NOW - 5_400_000) / 1000, NOW)).toBe("1h 30m");
      expect(formatCompactRelativeTime(NOW - 30_000, "en", NOW)).toBe("now");
      expect(formatCompactRelativeTime(NOW - 364 * 86_400_000, "en", NOW)).toBe("12mo ago");
      expect(formatCompactRelativeTime(NOW - 3 * 86_400_000, "zh-CN", NOW)).toBe("3天前");
    });
  });
});
